import { serviceDb, sql } from '@flake/db';
import { emailConfigured } from './env';
import { notFound } from 'next/navigation';
import { isOutboundAdmin } from './outbound';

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
export const isTestCompany = (name: string) => /^(QA |Test Co)/.test(name) || /\(Demo\)/.test(name);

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
 * The read-only tabs of one company (issue 250). Each tab loads only its own rows. What never leaves this file: a
 * street (lots are named by customer, city and ZIP, since a lot's label is often its street address), a driver's
 * phone or email, a customer's contact details, any token link, a pay link, a message body, a photo path.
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

/**
 * City and ZIP from a one-line address, never the street. "1470 Detroit Ave, Lakewood, OH 44107" gives
 * "Lakewood 44107"; "100 Lake Ave Lakewood OH" (no commas) gives only a ZIP if it has one.
 */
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

export interface AdminCustomer { id: string; name: string; kind: string; archived: boolean; places: string[]; signed: number; waiting: number; draft: number }
export async function adminCustomers(tenantId: string): Promise<AdminCustomer[]> {
  const out = await rows<Omit<AdminCustomer, 'places'> & { addresses: string[] | null }>(sql`
    select c.id, c.name, c.kind, c.archived_at is not null as archived,
      (select array_agg(s.address order by s.created_at) from site s where s.customer_id = c.id) as addresses,
      (select count(*) from contract k join site s on s.id = k.site_id where s.customer_id = c.id and k.status = 'accepted')::int as signed,
      (select count(*) from contract k join site s on s.id = k.site_id where s.customer_id = c.id and k.status = 'sent')::int as waiting,
      (select count(*) from contract k join site s on s.id = k.site_id where s.customer_id = c.id and k.status = 'draft')::int as draft
    from customer c where c.tenant_id = ${tenantId} order by c.archived_at nulls first, c.name limit ${TAB_LIMIT.customers}`);
  return out.map(({ addresses, ...c }) => ({ ...c, places: [...new Set((addresses ?? []).map(cityZip).filter(Boolean))] }));
}

/** A lot named without its street: its customer, then city and ZIP. */
export const lotName = (customer: string | null, address: string | null) => [customer ?? 'No customer', cityZip(address)].filter(Boolean).join(', ');

export interface AdminLot { id: string; name: string; active: boolean; nws: string | null; routes: string[] }
export async function adminLots(tenantId: string): Promise<AdminLot[]> {
  const out = await rows<{ id: string; customer: string | null; address: string | null; active: boolean; nws_office: string | null; nws_grid_x: number | null; nws_grid_y: number | null; routes: string[] | null }>(sql`
    select s.id, c.name as customer, s.address, s.active, s.nws_office, s.nws_grid_x, s.nws_grid_y,
      (select array_agg(r.name order by r.name) from route_stop rs join route r on r.id = rs.route_id where rs.site_id = s.id and r.archived_at is null) as routes
    from site s left join customer c on c.id = s.customer_id where s.tenant_id = ${tenantId}
    order by s.active desc, c.name nulls last, s.created_at limit ${TAB_LIMIT.lots}`);
  return out.map((s) => ({ id: s.id, name: lotName(s.customer, s.address), active: s.active, nws: s.nws_office ? `${s.nws_office} ${s.nws_grid_x},${s.nws_grid_y}` : null, routes: s.routes ?? [] }));
}

export type LinkState = 'none' | 'not_sent' | 'sent' | 'opened';
export interface AdminDriver { id: string; name: string; kind: string; active: boolean; link: LinkState; link_storm: string | null; link_at: string | null; last_seen: string | null }
/** Where each driver's latest route link stands, and when Flake last heard from them. Never the link itself. */
export async function adminDrivers(tenantId: string): Promise<AdminDriver[]> {
  const out = await rows<{ id: string; name: string; kind: string; active: boolean; storm: string | null; published_at: string | null; shared_by_hand_at: string | null; link_opened_at: string | null; has_run: boolean; last_seen: string | null }>(sql`
    select cm.id, cm.name, cm.kind, cm.active, lr.storm, lr.published_at, lr.shared_by_hand_at, lr.link_opened_at, lr.id is not null as has_run,
      greatest((select max(r.link_opened_at) from storm_run r where r.crew_id = cm.id),
        (select max(coalesce(v.departed_received_at, v.arrived_received_at)) from visit v where v.crew_id = cm.id)) as last_seen
    from crew_member cm
    left join lateral (select r.id, st.name as storm, r.published_at, r.shared_by_hand_at, r.link_opened_at from storm_run r join storm st on st.id = r.storm_id
      where r.crew_id = cm.id order by r.created_at desc limit 1) lr on true
    where cm.tenant_id = ${tenantId} order by cm.active desc, cm.name limit ${TAB_LIMIT.drivers}`);
  return out.map((d) => ({
    id: d.id, name: d.name, kind: d.kind, active: d.active, link_storm: d.storm, last_seen: d.last_seen,
    link: !d.has_run ? 'none' : d.link_opened_at ? 'opened' : d.published_at || d.shared_by_hand_at ? 'sent' : 'not_sent',
    link_at: d.link_opened_at ?? d.published_at ?? d.shared_by_hand_at,
  }));
}

export interface AdminRoute { id: string; name: string; archived: boolean; driver: string | null; stops: { seq: number; name: string; active: boolean }[] }
export async function adminRoutes(tenantId: string): Promise<AdminRoute[]> {
  const out = await rows<{ id: string; name: string; archived: boolean; driver: string | null; stops: { seq: number; customer: string | null; address: string | null; active: boolean }[] | null }>(sql`
    select r.id, r.name, r.archived_at is not null as archived, cm.name as driver,
      (select json_agg(json_build_object('seq', rs.seq, 'customer', c.name, 'address', s.address, 'active', s.active) order by rs.seq)
        from route_stop rs join site s on s.id = rs.site_id left join customer c on c.id = s.customer_id where rs.route_id = r.id) as stops
    from route r left join crew_member cm on cm.id = r.default_crew_id where r.tenant_id = ${tenantId}
    order by r.archived_at nulls first, r.name limit ${TAB_LIMIT.routes}`);
  return out.map((r) => ({ id: r.id, name: r.name, archived: r.archived, driver: r.driver, stops: (r.stops ?? []).map((s) => ({ seq: s.seq, name: lotName(s.customer, s.address), active: s.active })) }));
}

export interface AdminVisit { id: string; storm_id: string; arrived_at: string | null; departed_at: string | null; lot: string; driver: string | null; storm: string | null; photos: number }
async function visitRows(where: Query, limit: number): Promise<AdminVisit[]> {
  const out = await rows<{ id: string; storm_id: string; arrived_received_at: string | null; departed_received_at: string | null; customer: string | null; address: string | null; driver: string | null; storm: string | null; photos: number }>(sql`
    select v.id, v.storm_id, v.arrived_received_at, v.departed_received_at, c.name as customer, s.address, cm.name as driver, st.name as storm,
      (select count(*) from visit_photo p where p.visit_id = v.id)::int as photos
    from visit v join site s on s.id = v.site_id left join customer c on c.id = s.customer_id
      left join crew_member cm on cm.id = v.crew_id left join storm st on st.id = v.storm_id
    where ${where} order by v.arrived_received_at desc nulls last limit ${limit}`);
  return out.map((v) => ({ id: v.id, storm_id: v.storm_id, arrived_at: v.arrived_received_at, departed_at: v.departed_received_at, lot: lotName(v.customer, v.address), driver: v.driver, storm: v.storm, photos: v.photos }));
}

export const adminVisits = (tenantId: string) => visitRows(sql`v.tenant_id = ${tenantId}`, TAB_LIMIT.visits);

export interface AdminStorm { id: string; name: string; status: string; started_at: string; closed_at: string | null; closed_note: string | null; visit_count: number; visits: AdminVisit[] }
/** The latest storms, each with its visits (opened from the row). Photo counts only: no photo links at all. */
export async function adminStorms(tenantId: string): Promise<AdminStorm[]> {
  const storms = await rows<Omit<AdminStorm, 'visits'>>(sql`select st.id, st.name, st.status, st.started_at, st.closed_at, st.closed_note,
    (select count(*) from visit v where v.storm_id = st.id)::int as visit_count
    from storm st where st.tenant_id = ${tenantId} order by st.started_at desc limit ${TAB_LIMIT.storms}`);
  if (!storms.length) return [];
  const visits = await visitRows(sql`v.tenant_id = ${tenantId} and v.storm_id = any(${`{${storms.map((s) => s.id).join(',')}}`}::uuid[])`, TAB_LIMIT.storms * TAB_LIMIT.stormVisits);
  return storms.map((s) => ({ ...s, visits: visits.filter((v) => v.storm_id === s.id).slice(0, TAB_LIMIT.stormVisits) }));
}

export interface AdminBill { id: string; created_at: string; customer: string | null; storm: string | null; status: string; amount_cents: number }
/** Status and amount. Never the pay link or a Stripe id. */
export const adminBills = (tenantId: string) => rows<AdminBill>(sql`
  select d.id, d.created_at, c.name as customer, st.name as storm, d.status, coalesce(d.subtotal_cents, 0)::int as amount_cents
  from invoice_draft d left join customer c on c.id = d.customer_id left join storm st on st.id = d.storm_id
  where d.tenant_id = ${tenantId} order by d.created_at desc limit ${TAB_LIMIT.bills}`);

export interface AdminMessage { created_at: string; channel: string; template: string; status: string; to_owner: boolean }
/** Time, channel, kind and status, and whether it went to the owner. No address, no body. */
export const adminMessages = (tenantId: string, owner: string | null, limit: number = TAB_LIMIT.messages) => rows<AdminMessage>(sql`
  select created_at, channel, template, status, coalesce(lower(to_addr) = lower(${owner ?? ''}), false) as to_owner
  from message_log where tenant_id = ${tenantId} order by created_at desc limit ${limit}`);

/**
 * Who opened which tab of which company (issue 250), never row data. A failure to write it (say, before the table's
 * migration is applied) is logged and doesn't stop the page.
 */
export async function logAdminView(email: string | null | undefined, tenantId: string, tab: CompanyTab) {
  try {
    await serviceDb().execute(sql`insert into admin_view_log (admin_email, tenant_id, tab) values (${(email ?? 'unknown').toLowerCase()}, ${tenantId}, ${tab})`);
  } catch (e) {
    console.warn('admin_view_log not written:', (e as Error).message);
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
