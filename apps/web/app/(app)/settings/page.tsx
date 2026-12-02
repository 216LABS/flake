import { phone } from '@/lib/client';
import { and, crew_member, customer, desc, eq, isNull, route, site, yard, equipment_log, job, message_log, serviceDb, sql, storm, tenant, truck } from '@flake/db';
import { AccountingPanel } from './accounting-panel';
import { EquipmentPanel } from './equipment-panel';
import { listMaintenance } from '@/lib/maintenance';
import { complianceOverview } from '@/lib/compliance';
import { SectionPicker } from './section-picker';
import { fmtLocal, todayIn } from '@flake/core/time';
import { inFreeSeason } from '@flake/core/fees';
import { DEFAULT_RATE_CARD, type RateCard } from '@flake/core/quote';
import { Badge, buttonVariants, Card, PageHeader, Table, Td, Th } from '@flake/ui';
import Link from 'next/link';
import { TriggersPanel } from './triggers-panel';
import { defaultTrigger, triggerTable } from '@/lib/triggers';
import { saltSettings } from '@/lib/salt-triggers';
import { ButtonA, ButtonLink, proseLink } from '@/components/links';
import { asUser, requirePage } from '@/lib/auth';
import { baseUrl } from '@/lib/env';
import { canTextFrom } from '@/lib/messaging';
import { isPlatformAdmin, saltOrderingReady } from '@/lib/salt-orders';
import { isOutboundAdmin } from '@/lib/outbound';
import { SAMPLE_MESSAGES } from '@/lib/sms-admin';
import { breakerOpen, breakerState } from '@/lib/weather';
import { available, getProviders, getSetting } from '@/lib/providers';
import { listTeam } from '@/lib/team';
import { CHANNEL_LABEL, jobLabel, messageLabel, messageStatus } from '@/lib/labels';
import { PushPanel } from './push-panel';
import { NoShowPanel } from './noshow-panel';
import { FatiguePanel } from './fatigue-panel';
import { fatigueLimits } from '@/lib/fatigue';
import { noShowMinutes } from '@/lib/noshow';
import { canSeeUsage, cronCalls, deploymentUsage, plainJobError } from '@/lib/usage';
import { BusinessForm, CompanyForm, CrewPanel, LogoForm, PaymentsPanel, PlanPanel, RateCardForm, RetryJob, SmsSubmit, TeamPanel } from './panels';
import { logoUrl } from '@/lib/logo';
import { listSubCompanies } from '@/lib/subs';
import { tenantHasPro } from '@/lib/billing';
import { SubsPanel } from './subs-panel';
import { BranchesPanel } from './branches-panel';
import { branchCounts, listBranches } from '@/lib/branches';

export const metadata = { title: 'Settings' };

const TABS = [['company', 'Company'], ['rate', 'Rate card'], ['crew', 'Crew'], ['equipment', 'Equipment'], ['team', 'Team'], ['alerts', 'Alerts'], ['triggers', 'Snow triggers'], ['payments', 'Payments'], ['accounting', 'Accounting'], ['sms', 'Text messages'], ['plan', 'Plan'], ['data', 'Data export'], ['system', 'System']] as const;
/** Human names for the export buttons (issue 200). */
const EXPORT_LABEL: Record<string, string> = {
  customer: 'Customers', site: 'Lots', contract: 'Contracts', crew_member: 'Crew', route: 'Routes', storm: 'Storms', storm_run: 'Storm trucks', run_stop: 'Storm stops',
  visit: 'Visits', visit_photo: 'Visit photos', visit_correction: 'Visit corrections', problem_report: 'Driver problems', invoice_draft: 'Invoices', message_log: 'Messages',
  proof_packet: 'Proof packets', truck: 'Trucks', equipment_log: 'Equipment log', site_walk_item: 'Site walk notes',
};
const EXPORTS = ['customer', 'site', 'contract', 'crew_member', 'route', 'storm', 'storm_run', 'run_stop', 'visit', 'visit_photo', 'visit_correction', 'problem_report', 'invoice_draft', 'message_log', 'proof_packet', 'truck', 'equipment_log', 'site_walk_item'];

/** Everything in these saves through owner-only routes. */
const OWNER_TABS = ['company', 'rate', 'team', 'payments', 'sms', 'plan', 'data'];

export default async function Settings({ searchParams }: { searchParams: Promise<{ tab?: string; qbo?: string }> }) {
  const { tab: asked, qbo: qboNote } = await searchParams;
  const ctx = await requirePage();
  const owner = ctx.role === 'owner';
  // An unknown tab (an old bookmark, a typo) opens the first tab instead of a blank page.
  const tab = asked && TABS.some(([k]) => k === asked) ? asked : owner ? 'company' : 'crew';
  const allowed = owner || !OWNER_TABS.includes(tab);
  const readOnly = ctx.role === 'viewer';
  const t = ctx.tenant;
  const tz = t.timezone;
  const today = todayIn(tz);
  return (
    <>
      <PageHeader title="Settings" subtitle={`Your company, prices, crew and team. You're ${ctx.role === 'owner' ? 'the owner' : ctx.role === 'viewer' ? 'view-only' : `a ${ctx.role}`}.`} />
      {/* A phone or tablet gets one section picker; a desk gets tabs, wrapping rather than hiding any off the edge (issues 82, 128). */}
      <SectionPicker sections={TABS.filter(([k]) => owner || !OWNER_TABS.includes(k))} current={tab} />
      <nav aria-label="Settings sections" data-testid="settings-tabs" className="mb-5 hidden flex-wrap gap-x-1 whitespace-nowrap border-b border-line text-sm lg:flex">
        {TABS.filter(([k]) => owner || !OWNER_TABS.includes(k)).map(([k, label]) => <Link key={k} href={`/settings?tab=${k}`} data-testid={`tab-${k}`} aria-current={tab === k ? 'page' : undefined} className={`-mb-px border-b-2 px-3 py-2 font-medium ${tab === k ? 'border-ink font-semibold text-ink' : 'border-transparent text-muted hover:text-ink'}`}>{label}</Link>)}
      </nav>
      {!allowed ? <Card className="max-w-2xl" data-testid="owner-only"><p className="text-sm">Only an owner can open this.</p></Card> : null}
      {allowed && tab === 'company' ? <div className="space-y-4"><CompanyForm tenant={JSON.parse(JSON.stringify(t))} /><LogoForm url={logoUrl(t)} /></div> : null}
      {allowed && tab === 'rate' ? <RateCardForm card={(Object.keys(t.rate_card as object).length ? t.rate_card : DEFAULT_RATE_CARD) as RateCard} /> : null}
      {tab === 'crew' ? <fieldset disabled={readOnly} className={readOnly ? 'view-only contents' : 'contents'}><CrewPanel canText={canTextFrom(ctx.tenant)} cover={Object.fromEntries((await asUser(ctx, (tx) => complianceOverview(tx, tz))).subs.map((s) => [s.id, s.coverage]))} crew={JSON.parse(JSON.stringify(await asUser(ctx, (tx) => tx.select().from(crew_member).orderBy(crew_member.name))))} />{ctx.role === 'viewer' ? null : await (async () => {
        // Sub companies (issue 226).
        const d = await asUser(ctx, async (tx) => ({
          subs: await listSubCompanies(tx),
          lots: await tx.select({ id: site.id, label: site.label, customer: customer.name, sub_company_id: site.sub_company_id }).from(site).innerJoin(customer, eq(customer.id, site.customer_id)).where(eq(site.active, true)).orderBy(customer.name, site.label),
          drivers: await tx.select({ id: crew_member.id, name: crew_member.name, kind: crew_member.kind, sub_company_id: crew_member.sub_company_id }).from(crew_member).where(eq(crew_member.active, true)).orderBy(crew_member.name),
        }));
        return <SubsPanel subs={d.subs} lots={d.lots} drivers={d.drivers} block={t.block_lapsed_coi} owner={owner} pro={tenantHasPro(t)} />;
      })()}</fieldset> : null}
      {tab === 'equipment' ? await (async () => {
        const data = await asUser(ctx, async (tx) => ({
          trucks: await tx.select({ id: truck.id, name: truck.name, kind: truck.kind, plate: truck.plate, active: truck.active }).from(truck).orderBy(truck.name),
          logs: await tx.select().from(equipment_log).orderBy(desc(equipment_log.at)).limit(500),
          storms: await tx.select({ id: storm.id, name: storm.name }).from(storm).orderBy(desc(storm.started_at)).limit(20),
          reminders: await listMaintenance(tx),
        }));
        return <fieldset disabled={readOnly} className={readOnly ? 'view-only contents' : 'contents'}><EquipmentPanel tz={tz} trucks={data.trucks} storms={data.storms} logs={JSON.parse(JSON.stringify(data.logs))} reminders={JSON.parse(JSON.stringify(data.reminders))} /></fieldset>;
      })() : null}
      {tab === 'accounting' ? <AccountingPanel owner={owner} note={qboNote ?? null} /> : null}
      {tab === 'triggers' ? <TriggersPanel rows={await triggerTable(ctx.tenantId)} defaultIn={await defaultTrigger(ctx.tenantId)} saltDefault={(await saltSettings(ctx.tenantId)).default} owner={owner} canEdit={ctx.role !== 'viewer'} /> : null}
      {tab === 'alerts' ? <><PushPanel publicKey={(await getProviders()).push.publicKey} /><NoShowPanel minutes={await noShowMinutes(t.id)} canEdit={ctx.role === 'owner'} />{await (async () => { const l = await fatigueLimits(t.id); return <FatiguePanel warn={l.warn_hours} rest={l.min_rest_hours} canEdit={ctx.role === 'owner'} />; })()}</> : null}
      {allowed && tab === 'team' ? await (async () => {
        // Branches (issue 227): the list, what each holds, and everything that can move between them.
        const d = await asUser(ctx, async (tx) => {
          const list = await listBranches(tx);
          const counts = await branchCounts(tx);
          return {
            branches: list.map((b) => ({ id: b.id, name: b.name, yard: b.yard, counts: counts.get(b.id) ?? null })),
            items: list.length > 1 ? {
              site: await tx.select({ id: site.id, name: site.label, sub: customer.name, branch_id: site.branch_id }).from(site).innerJoin(customer, eq(customer.id, site.customer_id)).where(eq(site.active, true)).orderBy(customer.name, site.label),
              route: await tx.select({ id: route.id, name: route.name, sub: sql<null>`null`, branch_id: route.branch_id }).from(route).where(isNull(route.archived_at)).orderBy(route.name),
              crew: await tx.select({ id: crew_member.id, name: crew_member.name, sub: sql<null>`null`, branch_id: crew_member.branch_id }).from(crew_member).where(eq(crew_member.active, true)).orderBy(crew_member.name),
              yard: await tx.select({ id: yard.id, name: yard.name, sub: yard.address, branch_id: yard.branch_id }).from(yard).orderBy(yard.name),
            } : { site: [], route: [], crew: [], yard: [] },
          };
        });
        return <><TeamPanel members={await listTeam(ctx.tenantId)} me={ctx.userId} branches={d.branches} /><BranchesPanel branches={JSON.parse(JSON.stringify(d.branches))} items={d.items} /></>;
      })() : null}
      {allowed && tab === 'payments' ? <PaymentsPanel connected={Boolean(t.stripe_account_id)} enabled={await chargesEnabled(t)} payInstructions={t.pay_instructions} available={(await available()).payments} /> : null}
      {/* With texting off on the platform, one plain paragraph: no status, no verification wait, no form (STAR, Dec 2). */}
      {allowed && tab === 'sms' && !(await available()).sms ? (
        <Card className="max-w-2xl" data-testid="sms-unavailable">
          <h2 className="font-semibold">Text messages</h2>
          <p className="mt-2 text-sm">Flake doesn&apos;t send texts yet, so there&apos;s nothing to set up here. Drivers open their route from the QR code or the link on the storm board, and you can text that link from your own phone. When texting arrives, this is where you&apos;ll get your number verified.</p>
        </Card>
      ) : null}
      {allowed && tab === 'sms' && (await available()).sms ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Card>
            <h2 className="font-semibold">Your text number</h2>
            <p className="mt-1 text-sm">Status: <Badge tone={t.sms_status === 'approved' ? 'green' : t.sms_status === 'rejected' ? 'red' : t.sms_status === 'pending' ? 'amber' : 'gray'} data-testid="sms-status">{t.sms_status}</Badge></p>
            {t.sms_sender ? <p className="mt-1 text-sm">Number: {phone(t.sms_sender)}</p> : null}
            {t.sms_status_detail ? <p className="mt-1 text-sm text-danger">Reason: {t.sms_status_detail}. Fix the details and resubmit.</p> : null}
            <p className="mt-2 text-sm text-muted">Texts go out from your own verified toll-free number, in your legal business name. Fill in the business details, then submit: verification takes 3 to 5 business days. Until then crew links go by QR and copy-link.</p>
            <p className="mt-2 text-sm">Your public opt-in page: <Link className={proseLink} href={`/b/${t.slug}/sms`}>{baseUrl()}/b/{t.slug}/sms</Link></p>
            {/* No Twilio keys on the platform: say so rather than a submit that can only fail (issue 173). */}
            <SmsSubmit status={t.sms_status ?? 'none'} />
            <h3 className="mt-4 text-sm font-medium">Sample messages we submit</h3>
            <ul className="mt-1 list-disc pl-5 text-xs text-muted">{SAMPLE_MESSAGES(t.name).map((m) => <li key={m}>{m}</li>)}</ul>
          </Card>
          <BusinessForm tenant={JSON.parse(JSON.stringify(t))} />
        </div>
      ) : null}
      {allowed && tab === 'plan' ? <PlanPanel plan={t.plan} freeUntil={t.free_season_until} inSeason={inFreeSeason(t.free_season_until, today)} available={(await available()).payments} /> : null}
      {allowed && tab === 'data' ? (
        <Card className="max-w-2xl">
          <h2 className="font-semibold">Export your data</h2>
          <ButtonA className="mt-3" href="/api/settings/export?table=all" download data-testid="export-all">Download all (.zip)</ButtonA>
          <p className="mt-3 text-sm text-muted">Or one CSV per table. Records are kept 7 years by default because claims can arrive months or years later. Photos and PDFs stay available through their links.</p>
          <ul className="mt-3 flex flex-wrap gap-2" data-testid="exports">{EXPORTS.map((n) => <li key={n}><ButtonA size="sm" href={`/api/settings/export?table=${n}`} download data-testid={`export-${n}`}>{EXPORT_LABEL[n] ?? n}</ButtonA></li>)}</ul>
        </Card>
      ) : null}
      {allowed && tab === 'data' ? (
        // Issue 239: plenty of companies keep Jobber or Service Autopilot for lawn work. Winter bills go to the books here.
        <Card className="mt-4 max-w-2xl" data-testid="books-export">
          <h2 className="font-semibold">Winter bills back to your books</h2>
          <p className="mt-1 text-sm text-muted">Keep Jobber or Service Autopilot for lawn work if you use them; Flake doesn&apos;t sync with either. Your winter bills go to QuickBooks Online with the sync in <Link className={proseLink} href="/settings?tab=accounting">Settings, Accounting</Link>, or as one file you import into QuickBooks (or hand your bookkeeper).</p>
          <form className="mt-3 flex flex-wrap items-end gap-2" action="/api/billing/export.csv" method="get">
            <div><label className="block text-sm font-medium" htmlFor="bx-from">From</label><input id="bx-from" name="from" type="date" required className="min-h-11 rounded-md border border-line bg-surface px-2 text-base" data-testid="books-from" /></div>
            <div><label className="block text-sm font-medium" htmlFor="bx-to">To</label><input id="bx-to" name="to" type="date" required className="min-h-11 rounded-md border border-line bg-surface px-2 text-base" data-testid="books-to" /></div>
            <button type="submit" className={buttonVariants({ variant: 'outline' })} data-testid="books-download">Download invoices (QuickBooks CSV)</button>
          </form>
          <p className="mt-2 text-xs text-muted">Every approved storm bill for storms that started in those dates, one row per line, in QuickBooks Online&apos;s invoice import format.</p>
        </Card>
      ) : null}
      {tab === 'system' ? await SystemTab(ctx.tenantId, tz, ctx.email, owner) : null}
    </>
  );
}

/**
 * Coming back from Stripe onboarding, the webhook that says charges are on can lag or be missing. Ask Stripe directly
 * while it still says off, and save what it says, so the owner isn't left looking at a stale "not enabled".
 */
async function chargesEnabled(t: { id: string; stripe_account_id: string | null; stripe_charges_enabled: boolean | null }) {
  if (t.stripe_charges_enabled || !t.stripe_account_id) return Boolean(t.stripe_charges_enabled);
  const { payments } = await getProviders();
  const on = await payments.chargesEnabled?.(t.stripe_account_id).catch(() => false);
  if (on) await serviceDb().update(tenant).set({ stripe_charges_enabled: true }).where(eq(tenant.id, t.id));
  return Boolean(on);
}

/** Dead letters and weather poller health. The job table is server-only, so this filters by tenant explicitly. */
async function SystemTab(tenantId: string, tz: string, email: string | null, canRetry: boolean) {
  const db = serviceDb();
  const dead = await db.select().from(job).where(and(sql`${job.dead_at} is not null`, sql`${job.payload}->>'tenantId' = ${tenantId}`)).orderBy(desc(job.dead_at)).limit(50);
  const retrying = await db.select().from(job).where(and(sql`${job.done_at} is null`, sql`${job.dead_at} is null`, sql`${job.last_error} is not null`, sql`${job.payload}->>'tenantId' = ${tenantId}`)).orderBy(desc(job.id)).limit(50);
  const [{ queued } = { queued: 0 }] = await db.select({ queued: sql<number>`count(*)::int` }).from(job).where(and(sql`${job.done_at} is null`, sql`${job.dead_at} is null`, eq(sql`${job.payload}->>'tenantId'`, tenantId)));
  const breaker = await breakerState();
  const runs = (await getSetting<string[]>('worker.runs')) ?? [];
  const gaps = runs.slice(1).map((at, i) => Math.round((Date.parse(at) - Date.parse(runs[i]!)) / 1000));
  const usage = canSeeUsage(email) ? await deploymentUsage() : null;
  const calls = canSeeUsage(email) ? await cronCalls() : null;
  const messages = await db.select().from(message_log).where(eq(message_log.tenant_id, tenantId)).orderBy(desc(message_log.created_at)).limit(30);
  return (
    <div className="space-y-4">
      {usage ? (
        <Card className="max-w-2xl" data-testid="usage">
          <h2 className="font-semibold">Storage</h2>
          <p className="mt-1 text-sm">Photos and files: {usage.files_mb} of {usage.files_limit_mb} MB. Database: {usage.db_mb} of {usage.db_limit_mb} MB.</p>
          {usage.near_limit ? <p className="mt-1 text-sm font-medium text-danger">Nearly full. When files run out, photos wait on drivers&apos; phones until there is room.</p> : null}
        </Card>
      ) : null}
      <Card className="max-w-2xl">
        <h2 className="font-semibold">Weather poller</h2>
        <p className="mt-1 text-sm" data-testid="breaker">{breakerOpen(breaker) ? `Paused until ${fmtLocal(breaker.open_until!, tz)} after repeated errors.` : `Running. Consecutive failures: ${breaker.failures}.`}</p>
        <p className="mt-1 text-sm">Jobs queued for your company: {queued}</p>
        <p className="mt-1 text-sm" data-testid="worker-runs">{runs.length ? `Background worker last ran ${fmtLocal(runs[runs.length - 1]!, tz)}.${gaps.length ? ` Seconds between recent runs: ${gaps.join(', ')}.` : ''}` : 'Background worker: no scheduled runs recorded yet.'}</p>
      </Card>
      {canSeeUsage(email) ? (
        <Card className="max-w-2xl" data-testid="cron-calls">
          <h2 className="font-semibold">Scheduled calls</h2>
          {calls ? (
            <>
              <p className="mt-1 text-sm">{calls.failed ? `${calls.failed} of ${calls.total}` : `None of ${calls.total}`} calls from the database scheduler failed in about the last 6 hours.{calls.total && calls.failed / calls.total > 0.2 ? ' That is high: check the app is up and the Vault app_base_url is right.' : ''}</p>
              {calls.last_error ? <p className="mt-1 text-xs text-muted">Last failure{calls.last_failed_at ? ` ${fmtLocal(calls.last_failed_at, tz)}` : ''}: {calls.last_error}</p> : null}
              <p className="mt-1 text-xs text-muted">Every scheduled task is safe to miss once: the next call picks up the work.</p>
            </>
          ) : <p className="mt-1 text-sm text-muted">Not available here: the scheduler&apos;s log can&apos;t be read from this deployment.</p>}
        </Card>
      ) : null}
      {isOutboundAdmin(email) || (isPlatformAdmin(email) && (await saltOrderingReady())) ? (
        <Card className="max-w-2xl">
          <h2 className="font-semibold">216LABS</h2>
          {isOutboundAdmin(email) ? <p className="mt-2 flex flex-wrap gap-2"><ButtonLink size="sm" href="/admin/sending" data-testid="admin-sending-link">Which companies Flake sends for</ButtonLink><ButtonLink size="sm" href="/admin/companies" data-testid="admin-companies-link">Every company at a glance</ButtonLink></p> : null}
          {isPlatformAdmin(email) && (await saltOrderingReady()) ? <p className="mt-2"><ButtonLink size="sm" href="/admin/salt" data-testid="admin-salt-link">Salt suppliers and referral fees</ButtonLink></p> : null}
          {isPlatformAdmin(email) ? <p className="mt-2"><ButtonLink size="sm" href="/admin/feedback">Feedback</ButtonLink></p> : null}
        </Card>
      ) : null}
      <h2 className="font-semibold">Recent messages</h2>
      <Table stack data-testid="messages-table">
        <thead><tr><Th>When</Th><Th>Channel</Th><Th>To</Th><Th>Template</Th><Th>Status</Th></tr></thead>
        <tbody>
          {messages.map((m) => <tr key={m.id} data-testid="message-row" data-status={m.status ?? ''}><Td className="font-medium">{fmtLocal(m.created_at!, tz)}</Td><Td label="Channel">{m.channel ? CHANNEL_LABEL[m.channel] ?? m.channel : ""}</Td><Td label="To" className="wrap-anywhere">{m.to_addr?.startsWith("+") ? phone(m.to_addr) : m.to_addr}</Td><Td label="Message">{messageLabel(m.template)}</Td><Td label="Status">{messageStatus(m.status)}</Td></tr>)}
          {!messages.length ? <tr><Td colSpan={5}>None yet.</Td></tr> : null}
        </tbody>
      </Table>
      {retrying.length ? (
        <>
          <h2 className="font-semibold">Retrying</h2>
          <Table stack data-testid="retrying-jobs">
            <thead><tr><Th>Kind</Th><Th>Attempts</Th><Th>Error</Th><Th>Next try</Th></tr></thead>
            <tbody>
              {retrying.map((j) => <tr key={j.id}><Td className="font-medium">{jobLabel(j.kind)}</Td><Td label="Attempts">{j.attempts}</Td><Td label="Error">{plainJobError(j.last_error)}</Td><Td label="Next try">{fmtLocal(j.run_at!, tz)}</Td></tr>)}
            </tbody>
          </Table>
        </>
      ) : null}
      <h2 className="font-semibold">Failed jobs</h2>
      <Table stack data-testid="dead-jobs">
        <thead><tr><Th>Kind</Th><Th>Attempts</Th><Th>Error</Th><Th>When</Th><Th><span className="sr-only">Actions</span></Th></tr></thead>
        <tbody>
          {dead.map((j) => <tr key={j.id}><Td className="font-medium">{jobLabel(j.kind)}</Td><Td label="Attempts">{j.attempts}</Td><Td label="Error">{plainJobError(j.last_error)}</Td><Td label="When">{fmtLocal(j.dead_at!, tz)}</Td><Td>{canRetry ? <RetryJob id={j.id} /> : null}</Td></tr>)}
          {!dead.length ? <tr><Td colSpan={5}>None.</Td></tr> : null}
        </tbody>
      </Table>
    </div>
  );
}
