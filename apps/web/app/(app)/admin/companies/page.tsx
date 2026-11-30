import { Badge, PageHeader, Table, Td, Th } from '@flake/ui';
import { fmtLocal } from '@flake/core/time';
import Link from 'next/link';
import { requirePage } from '@/lib/auth';
import { companyBadges, isTestCompany, listCompanies, requireCompaniesAdmin } from '@/lib/admin-companies';
import { ButtonLink, entityLink, FilterTabs } from '@/components/links';

export const metadata = { title: 'Companies' };
export const dynamic = 'force-dynamic';

/**
 * 216LABS only (issue 245): every company before a storm, read-only. Set up, can hear about snow, has lots that will
 * trigger, nothing left running. The only action is the link to the sending switch.
 */
export default async function CompaniesAdmin({ searchParams }: { searchParams: Promise<{ all?: string }> }) {
  const ctx = await requirePage();
  requireCompaniesAdmin(ctx.email);
  const all = (await searchParams).all === '1';
  const rows = await listCompanies();
  const shown = all ? rows : rows.filter((r) => !isTestCompany(r.name));
  const tz = ctx.tenant.timezone;
  const day = (s: string | null) => (s ? fmtLocal(s, tz, { month: 'short', day: 'numeric', year: 'numeric' }) : 'never');
  return (
    <>
      <PageHeader title="Companies" subtitle="Every company on Flake, newest first. Read-only: open one for its messages, jobs and storms." actions={<ButtonLink size="sm" href="/admin/sending">Sending switch</ButtonLink>} />
      <FilterTabs label="Which companies" className="mb-3" items={[
        { href: '/admin/companies', label: `Real companies (${rows.filter((r) => !isTestCompany(r.name)).length})`, active: !all, testId: 'companies-real' },
        { href: '/admin/companies?all=1', label: `Show QA/demo too (${rows.length})`, active: all, testId: 'companies-all' },
      ]} />
      <Table stack data-testid="companies-table">
        <thead><tr><Th>Company</Th><Th>Setup</Th><Th>Alerts</Th><Th>Storms</Th><Th>Bills</Th></tr></thead>
        <tbody>
          {shown.map((r) => {
            const badges = companyBadges(r);
            return (
              <tr key={r.id} data-testid="company-row" data-company={r.name}>
                <Td className="wrap-anywhere">
                  <Link className={entityLink} href={`/admin/companies/${r.id}`} data-testid="company-open">{r.name}</Link>
                  <span className="block text-xs text-muted">{r.owner ?? 'No owner'}</span>
                  <span className="block text-xs text-muted">Joined {day(r.created_at)}, last sign-in {day(r.last_login)}</span>
                  {badges.length ? <span className="mt-1 flex flex-wrap gap-1" data-testid="company-badges">{badges.map((b) => <Badge key={b.key} tone={b.tone} data-badge={b.key}>{b.text}</Badge>)}</span> : null}
                </Td>
                <Td label="Setup" className="text-sm"><div className="min-w-0">
                  <span className="block">{r.customers} customers, {r.lots} lots ({r.lots_with_forecast} with forecast)</span>
                  <span className="block" data-testid="company-contracts">{r.signed} signed, {r.unsigned} waiting to sign</span>
                  <span className="block text-muted">{r.drivers} drivers, {r.routes} routes</span>
                </div></Td>
                <Td label="Alerts" className="text-sm"><div className="min-w-0">
                  <span className="block" data-testid="company-phones">{r.phones_with_alerts} {r.phones_with_alerts === 1 ? 'phone' : 'phones'} with alerts</span>
                  <span className="block">{r.open_alerts} open snow {r.open_alerts === 1 ? 'alert' : 'alerts'}</span>
                  <span className="block"><Link className={entityLink} href="/admin/sending">Sending {r.outbound_enabled ? 'on' : 'off'}</Link>{r.blocked_7d ? <span className="text-muted">, {r.blocked_7d} held this week</span> : null}</span>
                </div></Td>
                <Td label="Storms" className="text-sm"><div className="min-w-0">
                  {r.storms_running.length ? r.storms_running.map((s, i) => <span key={i} className="block" data-testid="company-storm">{s.name}: running since {fmtLocal(s.started_at, tz)}, {s.visits} visits</span>) : <span className="block text-muted">None running</span>}
                  <span className="block text-muted">{r.visits_7d} visits in 7 days</span>
                </div></Td>
                <Td label="Bills" className="text-sm">{r.bills_review} in review, {r.bills_out} approved, {r.bills_paid} paid</Td>
              </tr>
            );
          })}
          {!shown.length ? <tr><Td colSpan={5}>No companies yet.</Td></tr> : null}
        </tbody>
      </Table>
    </>
  );
}
