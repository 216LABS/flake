import { Badge, Card, Eyebrow, Table, Td, Th } from '@flake/ui';
import { fmtLocal } from '@flake/core/time';
import { notFound } from 'next/navigation';
import { after } from 'next/server';
import type { ReactNode } from 'react';
import { requireAdminPage } from '@/lib/auth';
import { isUuid } from '@/lib/http';
import { money } from '@/lib/client';
import {
  adminBills, adminCustomers, adminDrivers, adminLots, adminMessages, adminRoutes, adminStorms, adminVisits, asTab, COMPANY_TABS, companyBadges, companyDetail, companyHead, companyNames,
  logAdminView, isCompaniesAdmin, TAB_LABEL, TAB_LIMIT, tabCounts, type AdminVisit, type CompanyTab, type LinkState, type ListTab,
} from '@/lib/admin-companies';
import { billingLabel, CHANNEL_LABEL, invoiceStatus, kindLabel, messageLabel, messageStatus, stormStatus } from '@/lib/labels';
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
 * 216LABS only (issues 245 and 250): one company, read-only, in sections. Nothing here writes to the company or offers
 * an action. Everything needed to triage shows (Sam, Nov 30), except links that work as keys (route, quote, records and
 * pay links read "[link]") and photo storage paths (photos load through the admin-only route).
 */
export default async function CompanyAdmin({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string }> }) {
  const { email, timezone } = await requireAdminPage(isCompaniesAdmin);
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const head = await companyHead(id);
  if (!head) notFound();
  const tab = asTab((await searchParams).tab);
  // Recorded after the page is sent: the log never holds up a page (issue 253).
  after(() => logAdminView(email, id, tab));
  const [counts, companies] = await Promise.all([tabCounts(id), companyNames()]);
  const label = (t: CompanyTab) => (t === 'overview' ? TAB_LABEL[t] : `${TAB_LABEL[t]} (${counts[t]})`);
  const tz = timezone;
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
      <thead><tr><Th>Arrived</Th><Th>Lot</Th><Th>Driver</Th>{showStorm ? <Th>Storm</Th> : null}<Th>Work</Th><Th>Photos</Th></tr></thead>
      <tbody>
        {visits.map((v) => (
          <tr key={v.id} data-testid="admin-visit">
            <Td className="font-medium">{when(v.arrived_at) || 'Not yet'}{v.departed_at ? <span className="block text-xs font-normal text-muted">Left {when(v.departed_at)}</span> : null}</Td>
            <Td label="Lot" className="wrap-anywhere"><div className="min-w-0">{v.lot}{v.customer ? <span className="block text-xs text-muted">{v.customer}</span> : null}</div></Td>
            <Td label="Driver">{v.driver ?? 'No driver'}</Td>
            {showStorm ? <Td label="Storm" className="wrap-anywhere">{v.storm}</Td> : null}
            <Td label="Work" className="wrap-anywhere"><div className="min-w-0">{v.services.join(', ') || 'Nothing marked'}{v.depth_in !== null ? `, ${v.depth_in}"` : ''}{v.notes ? <span className="block text-xs text-muted">{v.notes}</span> : null}</div></Td>
            <Td label="Photos">
              {v.photo_ids.length ? (
                <div className="flex min-w-0 flex-wrap gap-1" data-testid="admin-photos">
                  {/* Through the admin-only photo route: the page never holds a storage path or a signed link. */}
                  {v.photo_ids.slice(0, 6).map((p) => <a key={p} href={`/api/admin/photos/${p}`} target="_blank" rel="noopener"><img src={`/api/admin/photos/${p}?thumb`} alt="Visit photo" loading="lazy" className="size-14 rounded object-cover" /></a>)}
                  {v.photo_ids.length > 6 ? <span className="self-center text-xs text-muted">+{v.photo_ids.length - 6}</span> : null}
                </div>
              ) : 'None'}
            </Td>
          </tr>
        ))}
        {!visits.length ? <Empty cols={showStorm ? 6 : 5}>No visits.</Empty> : null}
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
            <thead><tr><Th>Customer</Th><Th>Contact</Th><Th>Lots</Th><Th>Contracts</Th></tr></thead>
            <tbody>
              {list.map((c) => (
                <tr key={c.id} data-testid="admin-customer">
                  <Td className="wrap-anywhere font-medium">{c.name}<span className="block text-xs font-normal text-muted">{kindLabel(c.kind)}, {billingLabel(c.billing_mode)}{c.archived ? ', archived' : ''}</span></Td>
                  <Td label="Contact" className="wrap-anywhere"><div className="min-w-0">{c.contact_name ? <span className="block">{c.contact_name}</span> : null}{c.phone ? <span className="block" data-testid="admin-customer-phone">{c.phone}</span> : null}{c.email ? <span className="block">{c.email}</span> : null}{!c.contact_name && !c.phone && !c.email ? <span className="text-muted">None on file</span> : null}</div></Td>
                  <Td label="Lots" className="wrap-anywhere"><div className="min-w-0">{c.lots.length ? c.lots.map((l, i) => <span key={i} className="block">{l}</span>) : <span className="text-muted">No lots</span>}</div></Td>
                  <Td label="Contracts" className="wrap-anywhere"><div className="min-w-0">
                    <span className="block">{c.signed} signed, {c.waiting} waiting{c.draft ? `, ${c.draft} draft` : ''}</span>
                    {c.contracts.length ? (
                      <details className="mt-1"><summary className="cursor-pointer text-sm text-link">Prices</summary>
                        <ul className="mt-1 space-y-1 text-xs" data-testid="admin-contracts">
                          {c.contracts.map((k, i) => <li key={i}><span className="font-semibold">{k.season} {k.status === 'accepted' ? (k.office_recorded ? 'signed (recorded by the office)' : 'signed') : k.status === 'sent' ? 'waiting' : k.status}</span>, {k.lot}{k.services.map((s, j) => <span key={j} className="block">{s}</span>)}</li>)}
                        </ul>
                      </details>
                    ) : null}
                  </div></Td>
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
          <Table stack data-testid="admin-lots">
            <thead><tr><Th>Lot</Th><Th>Active</Th><Th>Forecast grid</Th><Th>Route</Th></tr></thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.id} data-testid="admin-lot">
                  <Td className="wrap-anywhere font-medium">{s.name}<span className="block text-xs font-normal text-muted">{s.customer ?? 'No customer'}</span></Td>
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
            <thead><tr><Th>Driver</Th><Th>Contact</Th><Th>Latest route link</Th><Th>Last seen</Th></tr></thead>
            <tbody>
              {list.map((d) => (
                <tr key={d.id} data-testid="admin-driver">
                  <Td className="wrap-anywhere font-medium">{d.name}<span className="block text-xs font-normal text-muted">{d.kind === 'sub' ? 'Subcontractor' : 'Employee'}{d.active ? '' : ', removed'}</span></Td>
                  <Td label="Contact" className="wrap-anywhere"><div className="min-w-0">{d.phone ? <span className="block" data-testid="admin-driver-phone">{d.phone}</span> : null}{d.email ? <span className="block">{d.email}</span> : null}{!d.phone && !d.email ? <span className="text-muted">None on file</span> : null}</div></Td>
                  <Td label="Latest route link"><div className="min-w-0"><Badge tone={LINK_WORD[d.link].tone} data-link={d.link}>{LINK_WORD[d.link].word}</Badge>{d.link_storm ? <span className="mt-1 block text-xs text-muted wrap-anywhere">{d.link_storm}{d.link_at ? `, ${when(d.link_at)}` : ''}</span> : null}</div></Td>
                  <Td label="Last seen">{when(d.last_seen) || 'Never'}</Td>
                </tr>
              ))}
              {!list.length ? <Empty cols={4}>No drivers.</Empty> : null}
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
                    {r.stops.map((s) => <li key={s.seq} className="wrap-anywhere"><span className="text-muted">{s.seq}.</span> {s.name}{s.customer ? <span className="text-muted">, {s.customer}</span> : null}{s.active ? '' : ' (inactive)'}</li>)}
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
                  <Td label="Status"><div className="min-w-0">{invoiceStatus(b.status)}{b.due_on ? <span className="block text-xs text-muted">Due {b.due_on}</span> : null}{b.status_detail ? <span className="block text-xs text-muted wrap-anywhere">{b.status_detail}</span> : null}</div></Td>
                  <Td label="Amount"><div className="min-w-0">
                    <span className="font-semibold">{money(b.amount_cents)}</span>
                    {b.lines.length || b.flags.length ? (
                      <details className="mt-1"><summary className="cursor-pointer text-sm text-link">{b.lines.length} {b.lines.length === 1 ? 'line' : 'lines'}{b.flags.length ? `, ${b.flags.length} flagged` : ''}</summary>
                        <ul className="mt-1 space-y-1 text-xs" data-testid="admin-bill-lines">
                          {b.lines.map((l, i) => <li key={i} className="flex justify-between gap-2 wrap-anywhere"><span>{l.description}</span><span className="shrink-0">{money(l.amount_cents)}</span></li>)}
                          {b.flags.map((f, i) => <li key={`f${i}`} className="text-warn-ink wrap-anywhere">{f}</li>)}
                        </ul>
                      </details>
                    ) : null}
                  </div></Td>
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

function MessagesTable({ list, when }: { list: { created_at: string; channel: string; template: string; status: string; to_owner: boolean; to?: string; body?: string }[]; when: (s: string | null) => string }) {
  return (
    <Table stack data-testid="company-messages">
      <thead><tr><Th>When</Th><Th>Channel</Th><Th>Message</Th><Th>Status</Th></tr></thead>
      <tbody>
        {list.map((m, i) => (
          <tr key={i} data-testid="admin-message">
            <Td className="font-medium">{when(m.created_at)}</Td>
            <Td label="Channel"><div className="min-w-0">{CHANNEL_LABEL[m.channel] ?? m.channel}{m.to ? <span className="block text-xs text-muted wrap-anywhere">{m.to}{m.to_owner ? ' (owner)' : ''}</span> : m.to_owner ? <span className="block text-xs text-muted">to the owner</span> : null}</div></Td>
            <Td label="Message" className="wrap-anywhere"><div className="min-w-0">{messageLabel(m.template)}{m.body ? <details className="mt-1"><summary className="cursor-pointer text-sm text-link">What it said</summary><p className="mt-1 whitespace-pre-wrap text-xs" data-testid="admin-message-body">{m.body}</p></details> : null}</div></Td>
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
