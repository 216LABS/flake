import { serviceDb, sql } from '@flake/db';
import postgres from 'postgres';
import { emailConfigured } from './env';
import { notFound } from 'next/navigation';
import { isOutboundAdmin } from './outbound';
import { isQaCompany } from './test-companies';
import { priceText } from './scope';

/**
 * 216LABS's read-only view of every company before a storm (issue 245): set up, can hear about snow, has anything that
 * will trigger, nothing left running. The ADMIN_EMAILS list only, the same gate as the sending switch.
 */
export const isCompaniesAdmin = isOutboundAdmin;

/** Both pages start here: anyone else gets the same 404 as a page that doesn't exist. */
export function requireCompaniesAdmin(email: string | null | undefined) {
  if (!isCompaniesAdmin(email)) notFound();
}

export interface CompanyRow {
  id: string;
  name: string;
  created_at: string;
  outbound_enabled: boolean;
  owner: string | null;
  last_login: string | null;
  customers: number;
  lots: number;
  lots_with_forecast: number;
  signed: number;
  unsigned: number;
  drivers: number;
  routes: number;
  phones_with_alerts: number;
  open_alerts: number;
  storms_running: { name: string; started_at: string; visits: number }[];
  visits_7d: number;
  bills_review: number;
  bills_out: number;
  bills_paid: number;
  blocked_7d: number;
}

export type Badge = { key: 'no_alerts' | 'no_trigger' | 'stale_storm' | 'no_forecast'; text: string; tone: 'red' | 'amber' };

/** QA and demo companies, hidden unless asked for. */
export const isTestCompany = (name: string) => isQaCompany(name) || /\(Demo\)/.test(name);

/** One query for every company: each count is its own subselect on indexed tenant_id columns. */
export async function listCompanies(): Promise<CompanyRow[]> {
  return (await serviceDb().execute(sql`
    select t.id, t.name, t.created_at, t.outbound_enabled,
      (select u.email from membership m join auth.users u on u.id = m.user_id where m.tenant_id = t.id and m.role = 'owner' order by u.created_at limit 1) as owner,
      (select max(u.last_sign_in_at) from membership m join auth.users u on u.id = m.user_id where m.tenant_id = t.id) as last_login,
      (select count(*) from customer c where c.tenant_id = t.id and c.archived_at is null)::int as customers,
      (select count(*) from site s where s.tenant_id = t.id and s.active)::int as lots,
      (select count(*) from site s where s.tenant_id = t.id and s.active and s.nws_office is not null)::int as lots_with_forecast,
      (select count(distinct k.site_id) from contract k join site s on s.id = k.site_id where k.tenant_id = t.id and s.active and k.status = 'accepted')::int as signed,
      (select count(*) from contract k join site s on s.id = k.site_id where k.tenant_id = t.id and s.active and k.status = 'sent')::int as unsigned,
      (select count(*) from crew_member cm where cm.tenant_id = t.id and cm.active)::int as drivers,
      (select count(*) from route r where r.tenant_id = t.id and r.archived_at is null)::int as routes,
      (select count(*) from push_subscription p join membership m on m.user_id = p.user_id and m.tenant_id = p.tenant_id where p.tenant_id = t.id and m.role in ('owner', 'dispatcher'))::int as phones_with_alerts,
      (select count(*) from trigger_alert a where a.tenant_id = t.id and a.status = 'open')::int as open_alerts,
      coalesce((select json_agg(json_build_object('name', st.name, 'started_at', st.started_at, 'visits', (select count(*) from visit v where v.storm_id = st.id)) order by st.started_at)
        from storm st where st.tenant_id = t.id and st.status = 'active'), '[]'::json) as storms_running,
      (select count(*) from visit v where v.tenant_id = t.id and v.arrived_received_at > now() - interval '7 days')::int as visits_7d,
      (select count(*) from invoice_draft d where d.tenant_id = t.id and d.status = 'draft')::int as bills_review,
      (select count(*) from invoice_draft d where d.tenant_id = t.id and d.status in ('approved', 'charged', 'sent', 'failed'))::int as bills_out,
      (select count(*) from invoice_draft d where d.tenant_id = t.id and d.status = 'paid')::int as bills_paid,
      (select count(*) from message_log ml where ml.tenant_id = t.id and ml.status = 'blocked' and ml.created_at > now() - interval '7 days')::int as blocked_7d
    from tenant t order by t.created_at desc`)) as unknown as CompanyRow[];
}

/**
 * What could go wrong for this company at the next storm. Since issue 244 office alerts email the company's own team
 * even with sending off, so "can't get alerts" means no phone has push on and there's no email either.
 */
export function companyBadges(r: CompanyRow, now = Date.now(), email = emailConfigured()): Badge[] {
  const out: Badge[] = [];
  if (r.phones_with_alerts === 0) out.push(email ? { key: 'no_alerts', text: 'No phone alerts', tone: 'amber' } : { key: 'no_alerts', text: "Can't get alerts", tone: 'red' });
  if (r.lots > 0 && r.signed === 0) out.push({ key: 'no_trigger', text: 'Nothing will trigger', tone: 'red' });
  if (r.storms_running.some((s) => s.visits === 0 && now - Date.parse(s.started_at) > 24 * 3600_000)) out.push({ key: 'stale_storm', text: 'Stale storm', tone: 'amber' });
  if (r.lots > r.lots_with_forecast) out.push({ key: 'no_forecast', text: `${r.lots - r.lots_with_forecast} ${r.lots - r.lots_with_forecast === 1 ? 'lot' : 'lots'} without forecast`, tone: 'amber' });
  return out;
}

/** Error text from a job, with anything that looks like an address, a phone number or a link taken out. */
export const scrubError = (s: string | null) =>
  (s ?? '').replace(/https?:\/\/\S+/g, '[link]').replace(/[^\s@]+@[^\s@]+/g, '[address]').replace(/\+?\d[\d\s().-]{8,}\d/g, '[number]').slice(0, 200);

/** One company in detail, for /admin/companies/[id]. Times, kinds and statuses only: no bodies, links or addresses. */
export async function companyDetail(tenantId: string) {
  const db = serviceDb();
  const [row] = (await listCompanies()).filter((r) => r.id === tenantId);
  if (!row) return null;
  const [t] = (await db.execute(sql`select business_legal_name, address, stripe_charges_enabled, pay_instructions, sms_status, logo_path from tenant where id = ${tenantId}`)) as unknown as {
    business_legal_name: string | null; address: { line1?: string } | null; stripe_charges_enabled: boolean | null; pay_instructions: string | null; sms_status: string | null; logo_path: string | null;
  }[];
  const [{ rate } = { rate: false }] = (await db.execute(sql`select exists (select 1 from app_setting where key = ${`setup.rate:${tenantId}`}) as rate`)) as unknown as { rate: boolean }[];
  const [{ routed } = { routed: 0 }] = (await db.execute(sql`select count(*)::int as routed from route_stop rs join route r on r.id = rs.route_id join site s on s.id = rs.site_id where rs.tenant_id = ${tenantId} and r.archived_at is null and s.active`)) as unknown as { routed: number }[];
  const setup = [
    { text: 'Legal name and address', done: Boolean(t?.business_legal_name?.trim() && t.address?.line1) },
    { text: 'Prices checked', done: Boolean(rate) },
    { text: 'A customer', done: row.customers > 0 },
    { text: 'Drivers', done: row.drivers > 0 },
    { text: 'Lots on a route', done: routed > 0 },
    { text: 'Snow alerts on a phone', done: row.phones_with_alerts > 0 },
    { text: 'A signed contract', done: row.signed > 0 },
    { text: 'How customers pay (Stripe or instructions)', done: Boolean(t?.stripe_charges_enabled || t?.pay_instructions?.trim()) },
    { text: 'Text number verified', done: t?.sms_status === 'approved' },
  ];
  // The owner's own address may show; anyone else's is reduced to the kind of recipient.
  const messages = (await db.execute(sql`select created_at, channel, template, status, case when lower(to_addr) = lower(${row.owner ?? ''}) then to_addr else null end as to_owner
    from message_log where tenant_id = ${tenantId} order by created_at desc limit 20`)) as unknown as { created_at: string; channel: string; template: string; status: string; to_owner: string | null }[];
  const jobs = ((await db.execute(sql`select id, kind, attempts, last_error, run_at, dead_at from job
    where payload->>'tenantId' = ${tenantId} and done_at is null and (dead_at is not null or (attempts > 0 and last_error is not null))
    order by coalesce(dead_at, run_at) desc limit 10`)) as unknown as { id: number; kind: string; attempts: number; last_error: string | null; run_at: string; dead_at: string | null }[])
    .map((j) => ({ ...j, last_error: scrubError(j.last_error) }));
  const storms = (await db.execute(sql`select st.id, st.name, st.status, st.started_at, st.closed_at, st.closed_note,
      (select count(*) from storm_run r where r.storm_id = st.id)::int as runs,
      (select count(*) from storm_run r where r.storm_id = st.id and (r.published_at is not null or r.shared_by_hand_at is not null))::int as sent,
      (select count(*) from storm_run r where r.storm_id = st.id and r.link_opened_at is not null)::int as opened,
      (select count(*) from visit v where v.storm_id = st.id)::int as visits
    from storm st where st.tenant_id = ${tenantId} order by st.started_at desc limit 10`)) as unknown as { id: string; name: string; status: string; started_at: string; closed_at: string | null; closed_note: string | null; runs: number; sent: number; opened: number; visits: number }[];
  return { row, setup, messages, jobs, storms };
}

/**
 * The read-only tabs of one company (issue 250). Each tab loads only its own rows. Sam (Nov 30): 216LABS sees
 * everything it needs to triage: addresses, phones and emails, contract prices, bill lines, message text and visit
 * photos. What still never reaches the page is a link that works as a key: a driver's route link, a quote or records
 * link, a pay link (each reads "[link]", also inside message text), and a photo's storage path (photos load through
 * the admin-only /api/admin/photos route).
 */
export const COMPANY_TABS = ['overview', 'customers', 'lots', 'drivers', 'routes', 'storms', 'visits', 'bills', 'messages'] as const;
export type CompanyTab = (typeof COMPANY_TABS)[number];
export type ListTab = Exclude<CompanyTab, 'overview'>;
export const TAB_LABEL: Record<CompanyTab, string> = {
  overview: 'Overview', customers: 'Customers', lots: 'Lots', drivers: 'Drivers', routes: 'Routes', storms: 'Storms', visits: 'Visits', bills: 'Bills', messages: 'Messages',
};
export const asTab = (s: string | undefined): CompanyTab => ((COMPANY_TABS as readonly string[]).includes(s ?? '') ? (s as CompanyTab) : 'overview');

/** How many rows each list holds at most; the tab says "latest N of M" past that. */
export const TAB_LIMIT: Record<ListTab, number> & { stormVisits: number } = { customers: 500, lots: 500, drivers: 500, routes: 200, storms: 50, visits: 200, bills: 200, messages: 100, stormVisits: 200 };

/** Any web address becomes "[link]": in a message body it may be a driver's route link or a pay link. */
export const noLinks = (s: string | null | undefined) => (s ?? '').replace(/https?:\/\/\S+/g, '[link]');

/** City and ZIP from a one-line address, without the street. Kept for places that only need the area. */
export function cityZip(address: string | null | undefined): string {
  if (!address) return '';
  const zip = address.match(/\b(\d{5})(?:-\d{4})?\s*(?:,?\s*(?:USA|US|United States))?\s*$/i)?.[1] ?? '';
  const parts = address.split(',').map((p) => p.trim()).filter(Boolean);
  const city = parts.slice(1).find((p) => !/\d/.test(p) && !/^[A-Z]{2}$/.test(p) && !/^(USA|US|United States)$/i.test(p)) ?? '';
  return [city, zip].filter(Boolean).join(' ');
}

type Query = ReturnType<typeof sql>;
const rows = async <T>(q: Query) => (await serviceDb().execute(q)) as unknown as T[];

/** The count on each tab: every row the company has in that table, the same numbers a plain SQL count gives. */
export async function tabCounts(tenantId: string): Promise<Record<ListTab, number>> {
  const [c] = await rows<Record<ListTab, number>>(sql`select
    (select count(*) from customer where tenant_id = ${tenantId})::int as customers,
    (select count(*) from site where tenant_id = ${tenantId})::int as lots,
    (select count(*) from crew_member where tenant_id = ${tenantId})::int as drivers,
    (select count(*) from route where tenant_id = ${tenantId})::int as routes,
    (select count(*) from storm where tenant_id = ${tenantId})::int as storms,
    (select count(*) from visit where tenant_id = ${tenantId})::int as visits,
    (select count(*) from invoice_draft where tenant_id = ${tenantId})::int as bills,
    (select count(*) from message_log where tenant_id = ${tenantId})::int as messages`);
  return c!;
}

/** A lot as the company knows it: its label, then the address when that adds anything. */
export const lotName = (label: string | null, address: string | null) => {
  const l = (label ?? '').trim();
  const a = (address ?? '').trim();
  if (!l) return a || 'A lot';
  return a && !a.toLowerCase().startsWith(l.toLowerCase()) ? `${l}, ${a}` : a || l;
};

export interface AdminContract { season: string; status: string; office_recorded: boolean; lot: string; services: string[] }
export interface AdminCustomer {
  id: string; name: string; kind: string; archived: boolean; contact_name: string | null; phone: string | null; email: string | null; billing_mode: string;
  lots: string[]; contracts: AdminContract[]; signed: number; waiting: number; draft: number;
}
export async function adminCustomers(tenantId: string): Promise<AdminCustomer[]> {
  const out = await rows<Omit<AdminCustomer, 'lots' | 'contracts' | 'signed' | 'waiting' | 'draft'> & { lots: { label: string; address: string }[] | null; contracts: { season: string; status: string; office_recorded: boolean; label: string; address: string; services: { service: string; pricing?: unknown }[] }[] | null }>(sql`
    select c.id, c.name, c.kind, c.archived_at is not null as archived, c.contact_name, c.phone_e164 as phone, c.email, c.billing_mode,
      (select json_agg(json_build_object('label', s.label, 'address', s.address) order by s.created_at) from site s where s.customer_id = c.id) as lots,
      (select json_agg(json_build_object('season', k.season, 'status', k.status, 'office_recorded', k.office_recorded, 'label', s.label, 'address', s.address, 'services', k.services) order by k.season desc, k.created_at desc)
        from contract k join site s on s.id = k.site_id where s.customer_id = c.id and k.status <> 'void') as contracts
    from customer c where c.tenant_id = ${tenantId} order by c.archived_at nulls first, c.name limit ${TAB_LIMIT.customers}`);
  return out.map((c) => {
    const contracts = (c.contracts ?? []).map((k) => ({
      season: k.season, status: k.status, office_recorded: k.office_recorded, lot: lotName(k.label, k.address),
      services: (Array.isArray(k.services) ? k.services : []).map((s) => `${serviceWord(s.service)}: ${priceText(s.pricing, k.season)}`),
    }));
    return {
      ...c, lots: (c.lots ?? []).map((l) => lotName(l.label, l.address)), contracts,
      signed: contracts.filter((k) => k.status === 'accepted').length, waiting: contracts.filter((k) => k.status === 'sent').length, draft: contracts.filter((k) => k.status === 'draft').length,
    };
  });
}
const serviceWord = (s: string) => ({ plow: 'Plow', salt: 'Salt', walk: 'Walks', shovel: 'Shovel' } as Record<string, string>)[s] ?? s.replace(/_/g, ' ');

export interface AdminLot { id: string; name: string; customer: string | null; active: boolean; nws: string | null; routes: string[] }
export async function adminLots(tenantId: string): Promise<AdminLot[]> {
  const out = await rows<{ id: string; label: string; address: string; customer: string | null; active: boolean; nws_office: string | null; nws_grid_x: number | null; nws_grid_y: number | null; routes: string[] | null }>(sql`
    select s.id, s.label, s.address, c.name as customer, s.active, s.nws_office, s.nws_grid_x, s.nws_grid_y,
      (select array_agg(r.name order by r.name) from route_stop rs join route r on r.id = rs.route_id where rs.site_id = s.id and r.archived_at is null) as routes
    from site s left join customer c on c.id = s.customer_id where s.tenant_id = ${tenantId}
    order by s.active desc, c.name nulls last, s.created_at limit ${TAB_LIMIT.lots}`);
  return out.map((s) => ({ id: s.id, name: lotName(s.label, s.address), customer: s.customer, active: s.active, nws: s.nws_office ? `${s.nws_office} ${s.nws_grid_x},${s.nws_grid_y}` : null, routes: s.routes ?? [] }));
}

export type LinkState = 'none' | 'not_sent' | 'sent' | 'opened';
export interface AdminDriver { id: string; name: string; kind: string; active: boolean; phone: string | null; email: string | null; link: LinkState; link_storm: string | null; link_at: string | null; last_seen: string | null }
/** Where each driver's latest route link stands, and when Flake last heard from them. Never the link itself. */
export async function adminDrivers(tenantId: string): Promise<AdminDriver[]> {
  const out = await rows<{ id: string; name: string; kind: string; active: boolean; phone: string | null; email: string | null; storm: string | null; published_at: string | null; shared_by_hand_at: string | null; link_opened_at: string | null; has_run: boolean; last_seen: string | null }>(sql`
    select cm.id, cm.name, cm.kind, cm.active, cm.phone_e164 as phone, cm.email, lr.storm, lr.published_at, lr.shared_by_hand_at, lr.link_opened_at, lr.id is not null as has_run,
      greatest((select max(r.link_opened_at) from storm_run r where r.crew_id = cm.id),
        (select max(coalesce(v.departed_received_at, v.arrived_received_at)) from visit v where v.crew_id = cm.id)) as last_seen
    from crew_member cm
    left join lateral (select r.id, st.name as storm, r.published_at, r.shared_by_hand_at, r.link_opened_at from storm_run r join storm st on st.id = r.storm_id
      where r.crew_id = cm.id order by r.created_at desc limit 1) lr on true
    where cm.tenant_id = ${tenantId} order by cm.active desc, cm.name limit ${TAB_LIMIT.drivers}`);
  return out.map((d) => ({
    id: d.id, name: d.name, kind: d.kind, active: d.active, phone: d.phone, email: d.email, link_storm: d.storm, last_seen: d.last_seen,
    link: !d.has_run ? 'none' : d.link_opened_at ? 'opened' : d.published_at || d.shared_by_hand_at ? 'sent' : 'not_sent',
    link_at: d.link_opened_at ?? d.published_at ?? d.shared_by_hand_at,
  }));
}

export interface AdminRoute { id: string; name: string; archived: boolean; driver: string | null; stops: { seq: number; name: string; customer: string | null; active: boolean }[] }
export async function adminRoutes(tenantId: string): Promise<AdminRoute[]> {
  const out = await rows<{ id: string; name: string; archived: boolean; driver: string | null; stops: { seq: number; label: string; address: string; customer: string | null; active: boolean }[] | null }>(sql`
    select r.id, r.name, r.archived_at is not null as archived, cm.name as driver,
      (select json_agg(json_build_object('seq', rs.seq, 'label', s.label, 'address', s.address, 'customer', c.name, 'active', s.active) order by rs.seq)
        from route_stop rs join site s on s.id = rs.site_id left join customer c on c.id = s.customer_id where rs.route_id = r.id) as stops
    from route r left join crew_member cm on cm.id = r.default_crew_id where r.tenant_id = ${tenantId}
    order by r.archived_at nulls first, r.name limit ${TAB_LIMIT.routes}`);
  return out.map((r) => ({ id: r.id, name: r.name, archived: r.archived, driver: r.driver, stops: (r.stops ?? []).map((s) => ({ seq: s.seq, name: lotName(s.label, s.address), customer: s.customer, active: s.active })) }));
}

export interface AdminVisit { id: string; storm_id: string; arrived_at: string | null; departed_at: string | null; lot: string; customer: string | null; driver: string | null; storm: string | null; services: string[]; depth_in: number | null; notes: string | null; photo_ids: string[]; photos: number }
async function visitRows(where: Query, limit: number): Promise<AdminVisit[]> {
  const out = await rows<{ id: string; storm_id: string; arrived_received_at: string | null; departed_received_at: string | null; label: string; address: string; customer: string | null; driver: string | null; storm: string | null; services: string[] | null; depth_in: number | null; notes: string | null; photo_ids: string[] | null }>(sql`
    select v.id, v.storm_id, v.arrived_received_at, v.departed_received_at, s.label, s.address, c.name as customer, cm.name as driver, st.name as storm,
      v.services, v.depth_in, v.notes, (select array_agg(p.id order by p.taken_device_at nulls last) from visit_photo p where p.visit_id = v.id) as photo_ids
    from visit v join site s on s.id = v.site_id left join customer c on c.id = s.customer_id
      left join crew_member cm on cm.id = v.crew_id left join storm st on st.id = v.storm_id
    where ${where} order by v.arrived_received_at desc nulls last limit ${limit}`);
  return out.map((v) => ({
    id: v.id, storm_id: v.storm_id, arrived_at: v.arrived_received_at, departed_at: v.departed_received_at, lot: lotName(v.label, v.address), customer: v.customer, driver: v.driver, storm: v.storm,
    services: Array.isArray(v.services) ? v.services.map(String) : [], depth_in: v.depth_in === null ? null : Number(v.depth_in), notes: noLinks(v.notes) || null, photo_ids: v.photo_ids ?? [], photos: (v.photo_ids ?? []).length,
  }));
}

export const adminVisits = (tenantId: string) => visitRows(sql`v.tenant_id = ${tenantId}`, TAB_LIMIT.visits);

export interface AdminStorm { id: string; name: string; status: string; started_at: string; closed_at: string | null; closed_note: string | null; visit_count: number; visits: AdminVisit[] }
/** The latest storms, each with its visits (opened from the row). */
export async function adminStorms(tenantId: string): Promise<AdminStorm[]> {
  const storms = await rows<Omit<AdminStorm, 'visits'>>(sql`select st.id, st.name, st.status, st.started_at, st.closed_at, st.closed_note,
    (select count(*) from visit v where v.storm_id = st.id)::int as visit_count
    from storm st where st.tenant_id = ${tenantId} order by st.started_at desc limit ${TAB_LIMIT.storms}`);
  if (!storms.length) return [];
  const visits = await visitRows(sql`v.tenant_id = ${tenantId} and v.storm_id = any(${`{${storms.map((s) => s.id).join(',')}}`}::uuid[])`, TAB_LIMIT.storms * TAB_LIMIT.stormVisits);
  return storms.map((s) => ({ ...s, visits: visits.filter((v) => v.storm_id === s.id).slice(0, TAB_LIMIT.stormVisits) }));
}

export interface AdminBill { id: string; created_at: string; customer: string | null; storm: string | null; status: string; status_detail: string | null; due_on: string | null; amount_cents: number; lines: { description: string; amount_cents: number }[]; flags: string[] }
/** Status, amount, lines and review flags. Never the pay link or a Stripe id. */
export async function adminBills(tenantId: string): Promise<AdminBill[]> {
  const out = await rows<Omit<AdminBill, 'lines' | 'flags'> & { lines: { description?: string; amount_cents?: number }[] | null; flags: { message?: string; code?: string }[] | null }>(sql`
    select d.id, d.created_at, c.name as customer, st.name as storm, d.status, d.status_detail, d.due_on, coalesce(d.subtotal_cents, 0)::int as amount_cents, d.lines, d.flags
    from invoice_draft d left join customer c on c.id = d.customer_id left join storm st on st.id = d.storm_id
    where d.tenant_id = ${tenantId} order by d.created_at desc limit ${TAB_LIMIT.bills}`);
  return out.map((b) => ({
    ...b, status_detail: noLinks(b.status_detail) || null,
    lines: (Array.isArray(b.lines) ? b.lines : []).map((l) => ({ description: noLinks(l.description ?? ''), amount_cents: Number(l.amount_cents ?? 0) })),
    flags: (Array.isArray(b.flags) ? b.flags : []).map((f) => noLinks(f.message ?? f.code ?? '')).filter(Boolean),
  }));
}

export interface AdminMessage { created_at: string; channel: string; template: string; status: string; to: string; to_owner: boolean; body: string }
/** Every message: when, how, to whom, what it said (any link in it reads "[link]"), and how it went. */
export async function adminMessages(tenantId: string, owner: string | null, limit: number = TAB_LIMIT.messages): Promise<AdminMessage[]> {
  const out = await rows<{ created_at: string; channel: string; template: string; status: string; to_addr: string; body: string | null }>(sql`
    select created_at, channel, template, status, to_addr, body from message_log where tenant_id = ${tenantId} order by created_at desc limit ${limit}`);
  return out.map((m) => ({ created_at: m.created_at, channel: m.channel, template: m.template, status: m.status, to: m.to_addr, to_owner: Boolean(owner && m.to_addr?.toLowerCase() === owner.toLowerCase()), body: noLinks(m.body) }));
}

/**
 * Who opened which tab of which company (issue 250), never row data. Called from `after()`, so the page is already
 * sent. On production this insert once stalled mid-query behind the pooler and held its connection until the 300 s
 * function timeout, which wedged the shared pool for other pages too (issue 253). So it uses its own one-connection
 * client, gives up after 3 seconds, and always closes that connection; the shared pool never sees it.
 */
export async function logAdminView(email: string | null | undefined, tenantId: string, tab: CompanyTab, timeoutMs = 3000) {
  const url = process.env.DATABASE_URL;
  if (!url) return;
  const own = postgres(url, { prepare: false, max: 1, connect_timeout: 3, idle_timeout: 1, onnotice: () => {} });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      own`insert into admin_view_log (admin_email, tenant_id, tab) values (${(email ?? 'unknown').toLowerCase()}::text, ${tenantId}::uuid, ${tab}::text)`,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs); }),
    ]);
  } catch (e) {
    console.warn('admin_view_log not written:', (e as Error).message);
  } finally {
    clearTimeout(timer);
    await own.end({ timeout: 0 }).catch(() => {});
  }
}

/** Name, owner and sending state for the page header, without counting every company. */
export async function companyHead(tenantId: string) {
  const [h] = await rows<{ id: string; name: string; outbound_enabled: boolean; owner: string | null }>(sql`select t.id, t.name, t.outbound_enabled,
    (select u.email from membership m join auth.users u on u.id = m.user_id where m.tenant_id = t.id and m.role = 'owner' order by u.created_at limit 1) as owner
    from tenant t where t.id = ${tenantId}`);
  return h ?? null;
}

/** Every company by name, QA and demo included, for the company dropdown. */
export const companyNames = () => rows<{ id: string; name: string }>(sql`select id, name from tenant order by lower(name)`);
