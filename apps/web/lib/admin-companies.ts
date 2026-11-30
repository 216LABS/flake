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
