import { Badge, Card, Eyebrow, Table, Td, Th } from '@flake/ui';
import { fmtLocal } from '@flake/core/time';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { requirePage } from '@/lib/auth';
import { isUuid } from '@/lib/http';
import { money } from '@/lib/client';
import {
  adminBills, adminCustomers, adminDrivers, adminLots, adminMessages, adminRoutes, adminStorms, adminVisits, asTab, COMPANY_TABS, companyBadges, companyDetail, companyHead, companyNames,
  logAdminView, requireCompaniesAdmin, TAB_LABEL, TAB_LIMIT, tabCounts, type AdminVisit, type CompanyTab, type LinkState, type ListTab,
} from '@/lib/admin-companies';
import { CHANNEL_LABEL, invoiceStatus, kindLabel, messageLabel, messageStatus, stormStatus } from '@/lib/labels';
import { Breadcrumb, FilterTabs } from '@/components/links';
import { CompanyPicker } from '../company-picker';

export const metadata = { title: 'Company' };
export const dynamic = 'force-dynamic';

const LINK_WORD: Record<LinkState, { word: string; tone: 'gray' | 'amber' | 'green' }> = {
  none: { word: 'No route link yet', tone: 'gray' },
  not_sent: { word: 'Link made, not sent', tone: 'gray' },
  sent: { word: 'Sent, never opened', tone: 'amber' },
  opened: { word: 'Opened', tone: 'green' },
};

/**
 * 216LABS only (issues 245 and 250): one company, read-only, in tabs. Nothing here writes to the company or offers an
 * action. No message bodies, token links, pay links, photo links, driver phones or emails, or streets; the only
 * address shown is the owner's email.
 */
export default async function CompanyAdmin({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string }> }) {
  const ctx = await requirePage();
  requireCompaniesAdmin(ctx.email);
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const head = await companyHead(id);
  if (!head) notFound();
  const tab = asTab((await searchParams).tab);
  const [counts, companies] = await Promise.all([tabCounts(id), companyNames(), logAdminView(ctx.email, id, tab)]);
  const label = (t: CompanyTab) => (t === 'overview' ? TAB_LABEL[t] : `${TAB_LABEL[t]} (${counts[t]})`);
  const tz = ctx.tenant.timezone;
  const when = (s: string | null) => (s ? fmtLocal(s, tz) : '');
  return (
    <>
      {/* One row to pick the company, and on a phone the section too; a desk gets the section tabs below. */}
      <div className="flex items-center justify-between gap-2">
        <Breadcrumb href="/admin/companies">All companies</Breadcrumb>
        <Badge className="mb-2 shrink-0" role="note" data-testid="admin-readonly">Platform admin view, read only</Badge>
      </div>
      <h1 className="sr-only">{head.name}</h1>
      <CompanyPicker companies={companies} current={id} section={tab} sections={COMPANY_TABS.map((t) => ({ value: t, label: label(t) }))} />
      <p className="mb-3 text-sm text-muted wrap-anywhere" data-testid="company-owner">{head.owner ?? 'No owner'}. Sending {head.outbound_enabled ? 'on' : 'off'}.</p>
      <FilterTabs label="Company sections" className="hidden md:flex" items={COMPANY_TABS.map((t) => ({
        href: t === 'overview' ? `/admin/companies/${id}` : `/admin/companies/${id}?tab=${t}`,
        label: t === 'overview' ? TAB_LABEL[t] : <>{TAB_LABEL[t]} <span className="ml-1 text-xs font-normal text-muted" data-testid="tab-count">{counts[t]}</span></>,
        active: t === tab,
        testId: `company-tab-${t}`,
      }))} />
      <section data-testid={`company-panel-${tab}`} aria-label={TAB_LABEL[tab]}>
        <Panel tab={tab} id={id} owner={head.owner} counts={counts} when={when} tz={tz} />
      </section>
    </>
  );
}

function Shown({ tab, n, total }: { tab: ListTab; n: number; total: number }) {
  return n < total ? <p className="mb-2 text-sm text-muted" data-testid="tab-capped">The latest {n} of {total} ({TAB_LIMIT[tab]} at most here).</p> : null;
}

function Empty({ cols, children }: { cols: number; children: ReactNode }) {
  return <tr><Td colSpan={cols}>{children}</Td></tr>;
}

function VisitsTable({ visits, when, showStorm, testId }: { visits: AdminVisit[]; when: (s: string | null) => string; showStorm: boolean; testId?: string }) {
  return (
    <Table stack data-testid={testId}>
      <thead><tr><Th>Arrived</Th><Th>Lot</Th><Th>Driver</Th>{showStorm ? <Th>Storm</Th> : null}<Th>Photos</Th></tr></thead>
      <tbody>
        {visits.map((v) => (
          <tr key={v.id} data-testid="admin-visit">
            <Td className="font-medium">{when(v.arrived_at) || 'Not yet'}{v.departed_at ? <span className="block text-xs font-normal text-muted">Left {when(v.departed_at)}</span> : null}</Td>
            <Td label="Lot" className="wrap-anywhere">{v.lot}</Td>
            <Td label="Driver">{v.driver ?? 'No driver'}</Td>
            {showStorm ? <Td label="Storm" className="wrap-anywhere">{v.storm}</Td> : null}
            <Td label="Photos">{v.photos}</Td>
          </tr>
        ))}
        {!visits.length ? <Empty cols={showStorm ? 5 : 4}>No visits.</Empty> : null}
      </tbody>
    </Table>
  );
}

async function Panel({ tab, id, owner, counts, when, tz }: { tab: CompanyTab; id: string; owner: string | null; counts: Record<ListTab, number>; when: (s: string | null) => string; tz: string }) {
  switch (tab) {
    case 'customers': {
      const list = await adminCustomers(id);
      return (
        <>
          <Shown tab={tab} n={list.length} total={counts.customers} />
          <Table stack data-testid="admin-customers">
            <thead><tr><Th>Customer</Th><Th>Where</Th><Th>Status</Th><Th>Contracts</Th></tr></thead>
            <tbody>
              {list.map((c) => (
                <tr key={c.id} data-testid="admin-customer">
                  <Td className="wrap-anywhere font-medium">{c.name}<span className="block text-xs font-normal text-muted">{kindLabel(c.kind)}</span></Td>
                  <Td label="Where" className="wrap-anywhere">{c.places.join('; ') || 'No lots'}</Td>
                  <Td label="Status">{c.archived ? <Badge>Archived</Badge> : <Badge tone="green">Active</Badge>}</Td>
                  <Td label="Contracts">{c.signed} signed, {c.waiting} waiting{c.draft ? `, ${c.draft} draft` : ''}</Td>
                </tr>
              ))}
              {!list.length ? <Empty cols={4}>No customers.</Empty> : null}
            </tbody>
          </Table>
        </>
      );
    }
    case 'lots': {
      const list = await adminLots(id);
      return (
        <>
          <Shown tab={tab} n={list.length} total={counts.lots} />
          <p className="mb-2 text-sm text-muted">Lots are named by customer, city and ZIP, never the street.</p>
          <Table stack data-testid="admin-lots">
            <thead><tr><Th>Lot</Th><Th>Active</Th><Th>Forecast grid</Th><Th>Route</Th></tr></thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.id} data-testid="admin-lot">
                  <Td className="wrap-anywhere font-medium">{s.name}</Td>
                  <Td label="Active">{s.active ? 'Yes' : 'No'}</Td>
                  <Td label="Forecast grid">{s.nws ?? <Badge tone="amber">Not mapped</Badge>}</Td>
                  <Td label="Route" className="wrap-anywhere">{s.routes.join(', ') || 'None'}</Td>
                </tr>
              ))}
              {!list.length ? <Empty cols={4}>No lots.</Empty> : null}
            </tbody>
          </Table>
        </>
      );
    }
    case 'drivers': {
      const list = await adminDrivers(id);
      return (
        <>
          <Shown tab={tab} n={list.length} total={counts.drivers} />
          <Table stack data-testid="admin-drivers">
            <thead><tr><Th>Driver</Th><Th>Latest route link</Th><Th>Last seen</Th></tr></thead>
            <tbody>
              {list.map((d) => (
                <tr key={d.id} data-testid="admin-driver">
                  <Td className="wrap-anywhere font-medium">{d.name}<span className="block text-xs font-normal text-muted">{d.kind === 'sub' ? 'Subcontractor' : 'Employee'}{d.active ? '' : ', removed'}</span></Td>
                  <Td label="Latest route link"><div className="min-w-0"><Badge tone={LINK_WORD[d.link].tone} data-link={d.link}>{LINK_WORD[d.link].word}</Badge>{d.link_storm ? <span className="mt-1 block text-xs text-muted wrap-anywhere">{d.link_storm}{d.link_at ? `, ${when(d.link_at)}` : ''}</span> : null}</div></Td>
                  <Td label="Last seen">{when(d.last_seen) || 'Never'}</Td>
                </tr>
              ))}
              {!list.length ? <Empty cols={3}>No drivers.</Empty> : null}
            </tbody>
          </Table>
        </>
      );
    }
    case 'routes': {
      const list = await adminRoutes(id);
      return (
        <>
          <Shown tab={tab} n={list.length} total={counts.routes} />
          <ul className="space-y-2" data-testid="admin-routes">
            {list.map((r) => (
              <li key={r.id} data-testid="admin-route">
                <details className="rounded-card border border-line-faint bg-surface">
                  <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                    <span className="font-medium wrap-anywhere">{r.name}</span>
                    <span className="text-sm text-muted">{r.stops.length} {r.stops.length === 1 ? 'stop' : 'stops'}, {r.driver ?? 'no driver'}</span>
                    {r.archived ? <Badge>Archived</Badge> : null}
                  </summary>
                  <ol className="space-y-1 border-t border-line-faint px-3 py-2 text-sm">
                    {r.stops.map((s) => <li key={s.seq} className="wrap-anywhere"><span className="text-muted">{s.seq}.</span> {s.name}{s.active ? '' : ' (inactive)'}</li>)}
                    {!r.stops.length ? <li className="text-muted">No stops.</li> : null}
                  </ol>
                </details>
              </li>
            ))}
            {!list.length ? <li className="text-sm text-muted">No routes.</li> : null}
          </ul>
        </>
      );
    }
    case 'storms': {
      const list = await adminStorms(id);
      return (
        <>
          <Shown tab={tab} n={list.length} total={counts.storms} />
          <ul className="space-y-2" data-testid="admin-storms">
            {list.map((s) => (
              <li key={s.id} data-testid="admin-storm">
                <details className="rounded-card border border-line-faint bg-surface">
                  <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                    <span className="font-medium wrap-anywhere">{s.name}</span>
                    <Badge tone={stormStatus(s.status).tone}>{stormStatus(s.status).word}</Badge>
                    <span className="text-sm text-muted">Started {when(s.started_at)}{s.closed_at ? `, closed ${when(s.closed_at)}` : ''}</span>
                    <span className="text-sm" data-testid="storm-visit-count">{s.visit_count} {s.visit_count === 1 ? 'visit' : 'visits'}</span>
                  </summary>
                  <div className="border-t border-line-faint p-2">
                    {s.closed_note ? <p className="mb-2 text-sm text-muted">{s.closed_note}</p> : null}
                    {s.visit_count > s.visits.length ? <p className="mb-2 text-sm text-muted">The latest {s.visits.length} of {s.visit_count}.</p> : null}
                    <VisitsTable visits={s.visits} when={when} showStorm={false} />
                  </div>
                </details>
              </li>
            ))}
            {!list.length ? <li className="text-sm text-muted">No storms.</li> : null}
          </ul>
        </>
      );
    }
    case 'visits': {
      const list = await adminVisits(id);
      return (
        <>
          <Shown tab={tab} n={list.length} total={counts.visits} />
          <VisitsTable visits={list} when={when} showStorm testId="admin-visits" />
        </>
      );
    }
    case 'bills': {
      const list = await adminBills(id);
      return (
        <>
          <Shown tab={tab} n={list.length} total={counts.bills} />
          <Table stack data-testid="admin-bills">
            <thead><tr><Th>Customer</Th><Th>Storm</Th><Th>Status</Th><Th>Amount</Th></tr></thead>
            <tbody>
              {list.map((b) => (
                <tr key={b.id} data-testid="admin-bill">
                  <Td className="wrap-anywhere font-medium">{b.customer ?? 'No customer'}<span className="block text-xs font-normal text-muted">{when(b.created_at)}</span></Td>
                  <Td label="Storm" className="wrap-anywhere">{b.storm ?? ''}</Td>
                  <Td label="Status">{invoiceStatus(b.status)}</Td>
                  <Td label="Amount">{money(b.amount_cents)}</Td>
                </tr>
              ))}
              {!list.length ? <Empty cols={4}>No bills.</Empty> : null}
            </tbody>
          </Table>
        </>
      );
    }
    case 'messages': {
      const list = await adminMessages(id, owner);
      return (
        <>
          <Shown tab={tab} n={list.length} total={counts.messages} />
          <MessagesTable list={list} when={when} />
        </>
      );
    }
    default:
      return <Overview id={id} when={when} tz={tz} />;
  }
}

function MessagesTable({ list, when }: { list: { created_at: string; channel: string; template: string; status: string; to_owner: boolean }[]; when: (s: string | null) => string }) {
  return (
    <Table stack data-testid="company-messages">
      <thead><tr><Th>When</Th><Th>Channel</Th><Th>Message</Th><Th>Status</Th></tr></thead>
      <tbody>
        {list.map((m, i) => (
          <tr key={i} data-testid="admin-message">
            <Td className="font-medium">{when(m.created_at)}</Td>
            <Td label="Channel">{CHANNEL_LABEL[m.channel] ?? m.channel}{m.to_owner ? <span className="block text-xs text-muted">to the owner</span> : null}</Td>
            <Td label="Message">{messageLabel(m.template)}</Td>
            <Td label="Status">{messageStatus(m.status)}</Td>
          </tr>
        ))}
        {!list.length ? <Empty cols={4}>None yet.</Empty> : null}
      </tbody>
    </Table>
  );
}

/** The #245 view: setup, recent storms, messages and failing work. */
async function Overview({ id, when }: { id: string; when: (s: string | null) => string; tz: string }) {
  const d = await companyDetail(id);
  if (!d) notFound();
  const badges = companyBadges(d.row);
  return (
    <>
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
                  <Td className="wrap-anywhere"><span className="font-medium">{s.name}</span><span className="block text-xs text-muted">Started {when(s.started_at)}{s.closed_at ? `, closed ${when(s.closed_at)}` : ''}</span>{s.closed_note ? <span className="block text-xs text-muted">{s.closed_note}</span> : null}</Td>
                  <Td label="Status"><Badge tone={stormStatus(s.status).tone}>{stormStatus(s.status).word}</Badge></Td>
                  <Td label="Routes">{s.runs} ({s.sent} sent, {s.opened} opened)</Td>
                  <Td label="Visits">{s.visits}</Td>
                </tr>
              ))}
              {!d.storms.length ? <Empty cols={4}>No storms yet.</Empty> : null}
            </tbody>
          </Table>
        </section>
      </div>
      <Eyebrow className="mb-2 mt-6">Last 20 messages</Eyebrow>
      <MessagesTable list={d.messages.map((m) => ({ ...m, to_owner: Boolean(m.to_owner) }))} when={when} />
      <Eyebrow className="mb-2 mt-6">Failed background work (last 10)</Eyebrow>
      <Table stack data-testid="company-jobs">
        <thead><tr><Th>Work</Th><Th>Tries</Th><Th>State</Th><Th>Last error</Th></tr></thead>
        <tbody>
          {d.jobs.map((j) => (
            <tr key={j.id}>
              <Td className="font-medium">{j.kind}</Td>
              <Td label="Tries">{j.attempts}</Td>
              <Td label="State">{j.dead_at ? `Gave up ${when(j.dead_at)}` : `Retrying, next ${when(j.run_at)}`}</Td>
              <Td label="Last error" className="wrap-anywhere text-xs">{j.last_error}</Td>
            </tr>
          ))}
          {!d.jobs.length ? <Empty cols={4}>Nothing failing.</Empty> : null}
        </tbody>
      </Table>
    </>
  );
}
