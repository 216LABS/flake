import { fmtLocal } from '@flake/core/time';
import { Badge, Card, Eyebrow, Stat, Table, Td, Th, Wordmark } from '@flake/ui';
import { notFound } from 'next/navigation';
import { money, phone, possessive } from '@/lib/client';
import { portalData, resolvePortal } from '@/lib/portal';
import { RequestVisit } from './request-visit';
import { ButtonA } from '@/components/links';
import { PhotoImg } from '@/components/photo-img';

export const metadata = { title: 'Your service records', robots: 'noindex, nofollow' };
export const dynamic = 'force-dynamic';

const SERVICE: Record<string, string> = { plow: 'Plowed', salt: 'Salted', walks: 'Walks cleared', haul: 'Snow hauled' };
const UNIT: Record<string, string> = { bag50lb: '50 lb bags', lb: 'lb', ton: 'tons', application: 'applications' };
const STATUS: Record<string, { label: string; tone: 'green' | 'amber' | 'red' | 'blue' }> = {
  paid: { label: 'Paid', tone: 'green' },
  charged: { label: 'Charged to card on file', tone: 'green' },
  sent: { label: 'Due', tone: 'amber' },
  approved: { label: 'Due', tone: 'amber' },
  failed: { label: 'Payment failed', tone: 'red' },
};

export default async function Portal({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const who = await resolvePortal(token);
  const data = who && (await portalData(who.customerId, who.tenantId));
  if (!data) notFound();
  const tz = data.company.timezone;
  const day = (iso: string) => fmtLocal(iso, tz, { weekday: 'short', month: 'short', day: 'numeric' });
  const time = (iso: string) => fmtLocal(iso, tz, { hour: 'numeric', minute: '2-digit' });
  // Every invoice still owed, with or without an online pay link (issue 60).
  const dueBills = data.invoices.filter((i) => i.due);
  // Seasonal installments owed sit beside storm bills, so the card counts everything owed (issue 119).
  const month = (p: string | null) => (p && /^\d{4}-\d{2}$/.test(p) ? new Date(`${p}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : null);
  const installmentName = (i: (typeof data.installments)[number]) => `${i.site}, ${i.season} installment ${i.seq}${i.of ? ` of ${i.of}` : ''}`;
  const due = [
    ...dueBills.map((i) => ({ id: i.id, name: i.storm, total_cents: i.total_cents, status: i.status, pay_link: i.pay_link, offline: !i.pay_link, anchor: `invoice-${i.id}` })),
    ...data.installments.filter((i) => i.due).map((i) => ({ id: i.id, name: installmentName(i), total_cents: i.total_cents, status: i.status, pay_link: null as string | null, offline: i.status === 'manual', anchor: `installment-${i.id}` })),
  ];
  // The phone is a link everywhere it's shown, so a customer on their phone can call in one tap.
  const tel = data.company.phone ? <a className="font-medium underline underline-offset-2" href={`tel:${data.company.phone}`}>{phone(data.company.phone)}</a> : null;
  const contact = <>{data.company.name}{tel ? <> at {tel}</> : null}</>;
  // The company's own words for how to pay it, or the usual way when it hasn't written any.
  const payHow = data.company.pay_instructions ? <span className="whitespace-pre-line" data-testid="pay-instructions">How to pay {data.company.name}: {data.company.pay_instructions}</span> : <>Pay {contact} the way you usually do, by check or over the phone.</>;
  // "10:32 AM to 10:58 AM", or one time when both fall in the same minute, instead of a window that reads as zero.
  const span = (from: string, to: string | null) => (to && time(to) !== time(from) ? `${time(from)} to ${time(to)}` : to ? `at ${time(from)}` : time(from));
  const photo = (id: string, thumb = false) => `/api/c/${token}/photo/${id}${thumb ? '?thumb=1' : ''}`;
  return (
    <div className="min-h-screen bg-tint">
      <header className="bg-slate-950 text-white">
        <div className="mx-auto max-w-3xl px-4 py-6">
          {data.company.logo ? <img src={data.company.logo} alt={`${data.company.name} logo`} className="mb-2 max-h-14 max-w-44 rounded bg-white object-contain p-1" data-testid="company-logo" /> : null}
          <p className="font-display text-lg font-semibold">{data.company.name}</p>
          <h1 className="font-display mt-1 text-3xl font-semibold leading-tight md:text-4xl">Service records for {data.customer.name}</h1>
          <p className="mt-1 text-sm text-slate-300">Every visit, with the time, what was done and the driver&apos;s photos. Times are {possessive(data.company.name)} local time.</p>
        </div>
        <div className="chevrons h-1.5" aria-hidden="true" />
      </header>
      <main className="mx-auto max-w-3xl space-y-6 px-4 py-6">
        {due.length ? (
          <Card className="border-warn-line bg-warn-tint" data-testid="portal-due">
            <h2 className="font-semibold">{due.length === 1 ? 'An invoice is waiting' : `${due.length} invoices are waiting`}</h2>
            <ul className="mt-2 space-y-1 text-sm">
              {due.map((i) => <li key={i.id}>{i.name}: <b className="tabular">{money(i.total_cents)}</b>{i.status === 'failed' ? ' (the last payment did not go through)' : ''}. <span className="mt-1 flex flex-wrap gap-2">{i.pay_link ? <ButtonA variant="accent" size="sm" href={i.pay_link}>View and pay</ButtonA> : null}<ButtonA size="sm" href={`#${i.anchor}`}>See what it&apos;s for</ButtonA></span></li>)}
            </ul>
            {due.some((i) => i.offline) ? <p className="mt-2 text-sm text-ink-2" data-testid="portal-pay-offline">Online payment isn&apos;t set up for {due.every((i) => i.offline) ? (due.length === 1 ? 'this' : 'these') : 'some of these'}. {payHow}</p> : null}
          </Card>
        ) : null}

        {data.sites.map((s) => {
          const done = s.visits.filter((v) => v.departed);
          const last = done[0];
          return (
            <section key={s.id} aria-labelledby={`site-${s.id}`} data-testid="portal-site">
              <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                <h2 id={`site-${s.id}`} className="font-display text-2xl font-semibold">{s.label}</h2>
                {s.contract?.status === 'accepted' ? <Badge tone="green">Season {s.contract.season}</Badge> : null}
              </div>
              <p className="mb-3 text-sm text-muted">{s.address}</p>
              {/* A quote to sign is the one thing to do here, so it gets its own box, not a button squeezed beside a badge. */}
              {s.quote ? (s.quote.url ? (
                <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-surface border border-beacon bg-beacon/10 p-3" data-testid="portal-quote">
                  <p className="text-sm font-medium">A quote for this lot is waiting for your signature.</p>
                  <ButtonA variant="accent" href={s.quote.url} className="w-full sm:w-auto" data-testid="portal-quote-link">Review and sign quote</ButtonA>
                </div>
              ) : <p className="mb-3"><Badge tone="amber" title="The quote link is in the email it came in.">Quote waiting, see your email</Badge></p>) : null}
              <div className="mb-3 grid grid-cols-2 gap-3">
                <Card><Stat label="Visits" value={done.length} note="Last 18 months" /></Card>
                <Card><Stat label="Last service" value={last ? day(last.departed!) : 'None yet'} note={last ? `Finished ${time(last.departed!)}` : 'No visits yet'} /></Card>
              </div>
              {s.visits.length ? (
                <ol className="space-y-2">
                  {s.visits.map((v, n) => {
                    const row = (
                      <li key={v.id} className="rounded-md border border-line-faint bg-surface p-3" data-testid="portal-visit">
                        <div>
                          <p className="font-semibold">{day(v.arrived)}, {span(v.arrived, v.departed)}</p>
                          <p className="text-xs text-muted">{v.storm}</p>
                        </div>
                        <p className="mt-0.5 text-sm text-ink-2">
                          {[
                            (v.departed ? (v.services.flatMap((x) => (SERVICE[x] ? [SERVICE[x]] : [])).join(', ') || 'Visit') : v.on_site_now ? 'Crew on site now' : 'Crew arrived. No finish time was recorded') + (v.replow ? ' (second pass)' : ''),
                            v.depth !== null ? `${v.depth}" of snow` : null,
                            v.salt?.length ? `Salt: ${v.salt.map((e) => `${e.qty} ${UNIT[e.unit] ?? e.unit}`).join(', ')}` : null,
                          ].filter(Boolean).join('. ')}
                        </p>
                        {v.photos.length ? (
                          <div className="mt-2 flex flex-wrap gap-2">
                            {v.photos.map((p) => (
                              <a key={p.id} href={photo(p.id)} target="_blank" rel="noopener" className="block text-xs text-muted">
                                <PhotoImg src={photo(p.id, true)} alt={`${p.phase === 'before' ? 'Before' : 'After'} photo, ${day(v.arrived)}`} loading="lazy" className="h-24 w-32 rounded-sm border border-line-faint bg-tint-2 object-cover" />
                                <span className="mt-0.5 block">{p.phase === 'before' ? 'Before' : 'After'}</span>
                              </a>
                            ))}
                          </div>
                        ) : null}
                      </li>
                    );
                    return n < 10 ? row : null;
                  })}
                </ol>
              ) : <Card className="text-sm text-muted">No visits yet. They show here as soon as the crew finishes.</Card>}
              {s.visits.length > 10 ? (
                <details className="mt-2">
                  <summary className="cursor-pointer text-sm font-semibold text-ink-2">All {s.visits.length} visits</summary>
                  <Table stack className="mt-2">
                    <thead><tr><Th>Date</Th><Th>Time</Th><Th>Done</Th><Th>Photos</Th></tr></thead>
                    <tbody>
                      {s.visits.slice(10).map((v) => (
                        <tr key={v.id}><Td className="font-medium">{day(v.arrived)}</Td><Td label="Time" className="tabular">{span(v.arrived, v.departed)}</Td><Td label="Done">{v.services.flatMap((x) => (SERVICE[x] ? [SERVICE[x]] : [])).join(', ')}</Td><Td label="Photos">{v.photos.map((p, i) => <a key={p.id} className="mr-1 inline-flex min-h-9 min-w-9 items-center justify-center rounded-control border border-line px-2 text-sm font-medium hover:border-ink" href={photo(p.id)} target="_blank" rel="noopener" aria-label={`Photo ${i + 1}`}>{i + 1}</a>)}</Td></tr>
                      ))}
                    </tbody>
                  </Table>
                </details>
              ) : null}
              {s.packets.length ? (
                <p className="mt-3 text-sm" data-testid="portal-packets">
                  Signed service records (PDF):{' '}
                  {/* One button per date range, the newest packet for it: the office may remake a packet, and three
                      identical "Dec 1 to Dec 31" buttons read as a mistake (journey walk, Nov 23). */}
                  {(() => {
                    const range = (p: { from: string | Date; to: string | Date }) => `${fmtLocal(p.from, tz, { month: 'short', day: 'numeric', year: 'numeric' })} to ${fmtLocal(p.to, tz, { month: 'short', day: 'numeric', year: 'numeric' })}`;
                    const seen = new Set<string>();
                    return s.packets.filter((p) => !seen.has(range(p)) && Boolean(seen.add(range(p)))).map((p) => <span key={p.id} className="mr-2 inline-block"><ButtonA size="sm" className="mt-1" href={`/api/c/${token}/packet/${p.id}`}>{range(p)} (PDF)</ButtonA></span>);
                  })()}
                </p>
              ) : null}
            </section>
          );
        })}

        {data.invoices.length ? (
          <section aria-labelledby="invoices">
            <Eyebrow id="invoices" className="mb-2">Invoices</Eyebrow>
            <ul className="space-y-2" data-testid="portal-invoices">
              {data.invoices.map((i) => (
                <li key={i.id} id={`invoice-${i.id}`} className="scroll-mt-4">
                  <details className="rounded-md border border-line-faint bg-surface" open={i.due} data-testid="portal-invoice">
                    <summary className="flex min-h-12 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                      <span className="font-medium">{i.storm}</span>
                      {i.total_cents === 0 ? <Badge tone="gray">No charge</Badge> : <Badge tone={STATUS[i.status ?? '']?.tone ?? 'blue'}>{STATUS[i.status ?? '']?.label ?? i.status}</Badge>}
                      <b className="tabular ml-auto">{money(i.total_cents)}</b>
                    </summary>
                    <div className="border-t border-line-faint px-3 py-2">
                      <ul className="divide-y divide-line-faint text-sm" data-testid="portal-invoice-lines">
                        {i.lines.map((l, n) => <li key={n} className="flex justify-between gap-3 py-1.5"><span>{l.description}{l.quantity > 1 ? ` (${l.quantity})` : ''}</span><span className="tabular shrink-0">{money(l.amount_cents)}</span></li>)}
                      </ul>
                      <p className="mt-2 flex justify-between text-sm font-semibold"><span>Total</span><span className="tabular">{money(i.total_cents)}</span></p>
                      {i.pay_link ? <ButtonA variant="accent" className="mt-2" href={i.pay_link}>View and pay</ButtonA>
                        : i.due ? <p className="mt-2 text-sm text-ink-2">{payHow}</p> : null}
                      {i.total_cents > 0 ? <ButtonA className="ml-2 mt-2" href={`/api/c/${token}/invoice/${i.id}`} target="_blank" rel="noopener" data-testid="portal-invoice-pdf">Invoice PDF</ButtonA> : null}
                    </div>
                  </details>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {data.installments.length ? (
          <section aria-labelledby="installments">
            <Eyebrow id="installments" className="mb-2">Seasonal installments</Eyebrow>
            <ul className="divide-y divide-line-faint rounded-md border border-line-faint bg-surface" data-testid="portal-installments">
              {data.installments.map((i) => (
                <li key={i.id} id={`installment-${i.id}`} className="flex scroll-mt-4 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2" data-testid="portal-installment">
                  <span className="min-w-0"><span className="font-medium">{installmentName(i)}</span>{month(i.period) ? <span className="block text-xs text-muted">{month(i.period)}</span> : null}</span>
                  <Badge tone={i.status === 'paid' ? 'green' : i.status === 'failed' ? 'red' : 'amber'}>{i.status === 'paid' ? 'Paid' : i.status === 'failed' ? 'Payment failed' : i.status === 'sent' ? 'Due, invoice emailed' : 'Due'}</Badge>
                  <b className="tabular ml-auto">{money(i.total_cents)}</b>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <RequestVisit token={token} company={data.company.name} sites={data.customer.archived ? [] : data.sites.filter((x) => x.active).map((x) => ({ id: x.id, label: x.label }))} />

        <footer className="border-t border-line-faint pt-4 text-sm text-muted">
          <p>Questions about a visit or a bill? Contact {data.company.name}{tel ? <> at {tel}</> : null}{data.company.email ? <> or <a className="text-link underline" href={`mailto:${data.company.email}`}>{data.company.email}</a></> : null}.</p>
          <p className="mt-1 text-xs">This link is private to {data.customer.name}. Anyone with it can see these records, so share it only with people who should.</p>
          <div className="mt-4 flex items-center gap-2 text-xs text-faint">Records kept by <Wordmark inverse={false} className="text-base" /></div>
        </footer>
      </main>
    </div>
  );
}
