import { Badge, Button, Input, PageHeader, Table, Td, Th } from '@flake/ui';
import { fmtLocal } from '@flake/core/time';
import Link from 'next/link';
import { requireAdminPage } from '@/lib/auth';
import { companyBadges, isTestCompany, listCompanies, isCompaniesAdmin } from '@/lib/admin-companies';
import { cronStatus } from '@/lib/cron-status';
import { ButtonLink, entityLink, FilterTabs } from '@/components/links';
import { CompanyPicker } from './company-picker';

export const metadata = { title: 'Companies' };
export const dynamic = 'force-dynamic';

/**
 * 216LABS only (issue 245): every company before a storm, read-only. Set up, can hear about snow, has lots that will
 * trigger, nothing left running. The only action is the link to the sending switch.
 */
export default async function CompaniesAdmin({ searchParams }: { searchParams: Promise<{ all?: string; q?: string }> }) {
  const { timezone } = await requireAdminPage(isCompaniesAdmin);
  const sp = await searchParams;
  const all = sp.all === '1';
  // Search by company name (issue 250), across QA and demo companies too when they're shown.
  const q = (sp.q ?? '').trim().slice(0, 100);
  const [rows, scheduled] = await Promise.all([listCompanies(), cronStatus().catch(() => [])]);
  const shown = (all ? rows : rows.filter((r) => !isTestCompany(r.name))).filter((r) => !q || r.name.toLowerCase().includes(q.toLowerCase()));
  const keep = (more: string) => [more, q ? `q=${encodeURIComponent(q)}` : ''].filter(Boolean).join('&');
  const tz = timezone;
  const day = (s: string | null) => (s ? fmtLocal(s, tz, { month: 'short', day: 'numeric', year: 'numeric' }) : 'never');
  return (
    <>
      <PageHeader title="Companies" subtitle="Every company on Flake, newest first. Read-only: open one for its messages, jobs and storms." actions={<ButtonLink size="sm" href="/admin/sending">Sending switch</ButtonLink>} />
      {/* Issue 256: every scheduled route at a glance, with the error when one is failing. */}
      <section className="mb-3 rounded-md border border-line bg-surface p-3 text-sm" data-testid="scheduled-jobs" aria-label="Scheduled jobs">
        <h2 className="font-semibold text-ink">Scheduled jobs</h2>
        <ul className="mt-1 grid gap-1 sm:grid-cols-2">
          {scheduled.map((s) => (
            <li key={s.route} data-testid="scheduled-job" data-route={s.route} data-state={s.state} className="min-w-0">
              <Badge tone={s.state === 'ok' ? 'green' : s.state === 'failing' ? 'red' : 'amber'}>{s.state === 'ok' ? 'OK' : s.state === 'failing' ? 'Failing' : 'Late'}</Badge>{' '}
              <span className="text-ink">{s.name}</span>{' '}
              <span className="text-muted">every {s.every_min < 60 ? `${s.every_min} min` : `${s.every_min / 60} h`}, last worked {s.last_ok_min === null ? 'not yet seen' : s.last_ok_min < 1 ? 'just now' : s.last_ok_min < 120 ? `${s.last_ok_min} min ago` : `${Math.round(s.last_ok_min / 60)} h ago`}</span>
              {s.error ? <span className="block wrap-anywhere text-xs text-danger-ink">{s.error}</span> : null}
            </li>
          ))}
        </ul>
      </section>
      <CompanyPicker companies={[...rows].sort((a, b) => a.name.localeCompare(b.name)).map((r) => ({ id: r.id, name: r.name }))} />
      <FilterTabs label="Which companies" className="mb-3" items={[
        { href: `/admin/companies${keep('') ? `?${keep('')}` : ''}`, label: `Real (${rows.filter((r) => !isTestCompany(r.name)).length})`, active: !all, testId: 'companies-real' },
        { href: `/admin/companies?${keep('all=1')}`, label: `With QA/demo (${rows.length})`, active: all, testId: 'companies-all' },
      ]} />
      <form method="get" action="/admin/companies" role="search" className="mb-3 flex max-w-md gap-2">
        {all ? <input type="hidden" name="all" value="1" /> : null}
        <Input type="search" name="q" defaultValue={q} aria-label="Find a company by name" placeholder="Find a company by name" className="min-w-0 flex-1" data-testid="companies-search" />
        <Button type="submit" variant="outline" data-testid="companies-search-go">Find</Button>
      </form>
      {q ? <p className="mb-2 text-sm text-muted" data-testid="companies-search-note">{shown.length} {shown.length === 1 ? 'company' : 'companies'} matching "{q}".</p> : null}
      <Table stack data-testid="companies-table">
        <thead><tr><Th>Company</Th><Th>Setup</Th><Th>Alerts</Th><Th>Storms</Th><Th>Bills</Th></tr></thead>
        <tbody>
          {shown.map((r) => {
            const badges = companyBadges(r);
            return (
              <tr key={r.id} data-testid="company-row" data-company={r.name}>
                <Td className="wrap-anywhere">
                  <Link prefetch={false} className={entityLink} href={`/admin/companies/${r.id}`} data-testid="company-open">{r.name}</Link>
                  <span className="block text-xs text-muted">{r.owner ?? 'No owner'}</span>
                  <span className="block text-xs text-muted">Joined {day(r.created_at)}, last sign-in {day(r.last_login)}</span>
                  {badges.length ? <span className="mt-1 flex flex-wrap gap-1" data-testid="company-badges">{badges.map((b) => <Badge key={b.key} tone={b.tone} data-badge={b.key}>{b.text}</Badge>)}</span> : null}
                </Td>
                {/* Numbers first and bold, zeros muted, so a company that needs a look stands out (issue 262). */}
                <Td label="Setup" className="text-sm"><div className="min-w-0">
                  <span className="block"><N n={r.customers} one="customer" />, <N n={r.lots} one="lot" /> <span className="text-muted">({r.lots_with_forecast} with forecast)</span></span>
                  <span className="block" data-testid="company-contracts"><N n={r.signed} one="signed" many="signed" />, <N n={r.unsigned} one="waiting to sign" many="waiting to sign" warn /></span>
                  <span className="block"><N n={r.drivers} one="driver" />, <N n={r.routes} one="route" /></span>
                </div></Td>
                <Td label="Alerts" className="text-sm"><div className="min-w-0">
                  <span className="block" data-testid="company-phones"><N n={r.phones_with_alerts} one="phone" /> with alerts</span>
                  <span className="block"><N n={r.open_alerts} one="open snow alert" warn /></span>
                  <span className="mt-1 flex flex-wrap items-center gap-2"><Link href="/admin/sending" className="inline-flex" aria-label={`Sending ${r.outbound_enabled ? 'on' : 'off'}: open the sending switch`} data-testid="company-sending"><Badge tone={r.outbound_enabled ? 'green' : 'gray'}>Sending {r.outbound_enabled ? 'on' : 'off'}</Badge></Link>{r.blocked_7d ? <span className="text-muted">{r.blocked_7d} held this week</span> : null}</span>
                </div></Td>
                <Td label="Storms" className="text-sm"><div className="min-w-0">
                  {r.storms_running.length ? r.storms_running.map((s, i) => <span key={i} className="block font-semibold text-warn-ink" data-testid="company-storm">{s.name}: running since {fmtLocal(s.started_at, tz)}, {s.visits} visits</span>) : <span className="block text-muted">None running</span>}
                  <span className="block"><N n={r.visits_7d} one="visit" /> in 7 days</span>
                </div></Td>
                <Td label="Bills" className="text-sm"><N n={r.bills_review} one="in review" many="in review" warn />, <N n={r.bills_out} one="approved" many="approved" />, <N n={r.bills_paid} one="paid" many="paid" /></Td>
              </tr>
            );
          })}
          {!shown.length ? <tr><Td colSpan={5}>{q ? 'No company by that name.' : 'No companies yet.'}</Td></tr> : null}
        </tbody>
      </Table>
    </>
  );
}

/** A count with its noun: bold when it's something, muted at zero, amber when it's something to act on. */
function N({ n, one, many, warn = false }: { n: number; one: string; many?: string; warn?: boolean }) {
  const word = n === 1 ? one : (many ?? `${one}s`);
  return <span className={n ? (warn ? 'font-semibold text-warn-ink' : 'font-semibold text-ink') : 'text-muted'}>{n} {word}</span>;
}
