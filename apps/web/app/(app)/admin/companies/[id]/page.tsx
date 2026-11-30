import { Badge, Card, Eyebrow, PageHeader, Table, Td, Th } from '@flake/ui';
import { fmtLocal } from '@flake/core/time';
import { notFound } from 'next/navigation';
import { requirePage } from '@/lib/auth';
import { isUuid } from '@/lib/http';
import { companyBadges, companyDetail, requireCompaniesAdmin } from '@/lib/admin-companies';
import { messageLabel, messageStatus, stormStatus } from '@/lib/labels';
import { Breadcrumb } from '@/components/links';

export const metadata = { title: 'Company' };
export const dynamic = 'force-dynamic';

/** 216LABS only (issue 245): one company, read-only. No message bodies, no links, no addresses but the owner's. */
export default async function CompanyAdmin({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage();
  requireCompaniesAdmin(ctx.email);
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const d = await companyDetail(id);
  if (!d) notFound();
  const tz = ctx.tenant.timezone;
  const badges = companyBadges(d.row);
  return (
    <>
      <Breadcrumb href="/admin/companies">Companies</Breadcrumb>
      <PageHeader title={d.row.name} subtitle={`${d.row.owner ?? 'No owner'}. Sending ${d.row.outbound_enabled ? 'on' : 'off'}.`} />
      {badges.length ? <p className="mb-4 flex flex-wrap gap-1">{badges.map((b) => <Badge key={b.key} tone={b.tone}>{b.text}</Badge>)}</p> : null}
      <div className="grid gap-6 lg:grid-cols-3">
        <section data-testid="company-setup">
          <Eyebrow className="mb-2">Setup: {d.setup.filter((s) => s.done).length} of {d.setup.length}</Eyebrow>
          <Card>
            <ul className="space-y-1 text-sm">
              {d.setup.map((s) => <li key={s.text} className="flex gap-2"><span aria-hidden="true" className={s.done ? 'text-ok-ink' : 'text-faint'}>{s.done ? '✓' : '○'}</span><span className={s.done ? 'text-muted' : ''}><span className="sr-only">{s.done ? 'Done: ' : 'Not done: '}</span>{s.text}</span></li>)}
            </ul>
          </Card>
        </section>
        <section className="lg:col-span-2" data-testid="company-storms">
          <Eyebrow className="mb-2">Storms</Eyebrow>
          <Table stack>
            <thead><tr><Th>Storm</Th><Th>Status</Th><Th>Routes</Th><Th>Visits</Th></tr></thead>
            <tbody>
              {d.storms.map((s) => (
                <tr key={s.id}>
                  <Td className="wrap-anywhere"><span className="font-medium">{s.name}</span><span className="block text-xs text-muted">Started {fmtLocal(s.started_at, tz)}{s.closed_at ? `, closed ${fmtLocal(s.closed_at, tz)}` : ''}</span>{s.closed_note ? <span className="block text-xs text-muted">{s.closed_note}</span> : null}</Td>
                  <Td label="Status"><Badge tone={stormStatus(s.status).tone}>{stormStatus(s.status).word}</Badge></Td>
                  <Td label="Routes">{s.runs} ({s.sent} sent, {s.opened} opened)</Td>
                  <Td label="Visits">{s.visits}</Td>
                </tr>
              ))}
              {!d.storms.length ? <tr><Td colSpan={4}>No storms yet.</Td></tr> : null}
            </tbody>
          </Table>
        </section>
      </div>
      <Eyebrow className="mb-2 mt-6">Last 20 messages</Eyebrow>
      <Table stack data-testid="company-messages">
        <thead><tr><Th>When</Th><Th>Channel</Th><Th>Message</Th><Th>Status</Th></tr></thead>
        <tbody>
          {d.messages.map((m, i) => (
            <tr key={i}>
              <Td className="font-medium">{fmtLocal(m.created_at, tz)}</Td>
              <Td label="Channel">{m.channel}{m.to_owner ? <span className="block text-xs text-muted wrap-anywhere">to the owner</span> : null}</Td>
              <Td label="Message">{messageLabel(m.template)}</Td>
              <Td label="Status">{messageStatus(m.status)}</Td>
            </tr>
          ))}
          {!d.messages.length ? <tr><Td colSpan={4}>None yet.</Td></tr> : null}
        </tbody>
      </Table>
      <Eyebrow className="mb-2 mt-6">Failed background work (last 10)</Eyebrow>
      <Table stack data-testid="company-jobs">
        <thead><tr><Th>Work</Th><Th>Tries</Th><Th>State</Th><Th>Last error</Th></tr></thead>
        <tbody>
          {d.jobs.map((j) => (
            <tr key={j.id}>
              <Td className="font-medium">{j.kind}</Td>
              <Td label="Tries">{j.attempts}</Td>
              <Td label="State">{j.dead_at ? `Gave up ${fmtLocal(j.dead_at, tz)}` : `Retrying, next ${fmtLocal(j.run_at, tz)}`}</Td>
              <Td label="Last error" className="wrap-anywhere text-xs">{j.last_error}</Td>
            </tr>
          ))}
          {!d.jobs.length ? <tr><Td colSpan={4}>Nothing failing.</Td></tr> : null}
        </tbody>
      </Table>
    </>
  );
}
