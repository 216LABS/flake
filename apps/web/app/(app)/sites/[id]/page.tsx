import { quotingSeason } from '@flake/core/time';
import { DEFAULT_RATE_CARD, suggestPrice, type RateCard } from '@flake/core/quote';
import { SiteWalk } from './site-walk';
import { contract, customer, desc, eq, site, site_pin, site_walk_item } from '@flake/db';
import { Badge, buttonVariants, PageHeader } from '@flake/ui';
import Link from 'next/link';
import { Fold } from '@/components/fold';
import { proseLink } from '@/components/links';
import { ServiceChips, SERVICES_FROM } from '@/components/service-chips';
import { ButtonA } from '@/components/links';
import { defaultTrigger } from '@/lib/triggers';
import { notFound } from 'next/navigation';
import { asUser, requirePage } from '@/lib/auth';
import { isUuid } from '@/lib/http';
import { getProviders } from '@/lib/providers';
import { contractPdfUrl, priorBilled, quoteUrl, recorderEmails, waitingLots } from '@/lib/quotes';
import { officeRecordText } from '@flake/core/agreement';
import { quoteShare } from '@/lib/share';
import { rationAreas } from '@/lib/salt-policy';
import { seasonTerms } from '@/lib/season-terms';
import { money } from '@/lib/client';
import { RationAreas } from './ration-areas';
import { contractStanding } from '@/lib/scope';
import { ContractList, NewQuote, RetireSite } from './site-actions';
import { SiteEditor } from './site-editor';

/** Snow seasons cross the new year: November 2026 and February 2027 are both 2026-27. */
export const metadata = { title: 'Site' };

export default async function SitePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const ctx = await requirePage();
  const data = await asUser(ctx, async (tx) => {
    const [s] = await tx.select().from(site).where(eq(site.id, id));
    if (!s) return null;
    const [c] = await tx.select().from(customer).where(eq(customer.id, s.customer_id));
    return { s, c: c!, walk: await tx.select().from(site_walk_item).where(eq(site_walk_item.site_id, id)).orderBy(desc(site_walk_item.created_at)), pins: await tx.select().from(site_pin).where(eq(site_pin.site_id, id)), contracts: await tx.select().from(contract).where(eq(contract.site_id, id)).orderBy(desc(contract.created_at)) };
  });
  if (!data) notFound();
  const { s, c, pins, contracts, walk } = data;
  const { tiles } = await getProviders();
  const signed = contracts.find((k) => k.status === 'accepted' && k.pdf_path);
  const pdf = signed?.pdf_path ? await contractPdfUrl(ctx.tenantId, signed.pdf_path) : null;
  const canEdit = ctx.role !== 'viewer';
  // A new quote starts from the rate card's price for this lot's measured area, like the new-customer wizard.
  const sqft = Number(s.area_confirmed_sqft ?? s.area_estimate_sqft ?? 0);
  const est = sqft > 0 ? suggestPrice({ sqft }, (Object.keys(ctx.tenant.rate_card as object).length ? ctx.tenant.rate_card : DEFAULT_RATE_CARD) as RateCard) : null;
  const suggested = est ? { per_push: est.per_push_cents, per_event: est.per_event_cents, seasonal: est.seasonal_cents, per_inch_tier: est.tiers[0]?.amount_cents ?? est.per_push_cents } : undefined;
  // A re-sign mid-season shows what is left to bill, the same words the customer signed (issue 156).
  // Which signed agreement prices this winter's storms (issue 157), when there's more than one.
  const standing = contractStanding(contracts.filter((k) => k.status === 'accepted'), new Date(), ctx.tenant.timezone);
  const inForceId = contracts.find((k) => k.status === 'accepted' && k.season === standing?.inForce)?.id;
  // Who recorded an agreement made outside Flake (issue 246), and how many lots share each waiting quote link.
  const recorders = await recorderEmails(contracts.map((k) => k.office_recorded_by));
  const waitingOnLink = await waitingLots(ctx.tenantId, contracts.filter((k) => k.status === 'draft' || k.status === 'sent').map((k) => k.quote_token_hash));
  const priors = await Promise.all(contracts.map((k) => (k.status === 'void' || k.status === 'declined' ? null : priorBilled(k))));
  return (
    <>
      <PageHeader title={<>{s.label}{s.active ? null : <Badge className="ml-2 align-middle" data-testid="retired-badge">retired</Badge>}</>} subtitle={<>{s.address}. Customer: <Link className={proseLink} href={`/customers/${c.id}`}>{c.name}</Link></>} actions={<Link className={buttonVariants({ variant: 'outline' })} href={`/proof?site=${s.id}`}>Proof packet</Link>} />
      <section className="mb-6 rounded-md border border-line-faint bg-surface p-3" data-testid="lot-services">
        <div className="flex flex-wrap items-center gap-2"><span className="text-sm font-semibold">Services</span><ServiceChips services={((contracts.find((k) => k.status === 'accepted' && k.season === standing?.inForce)?.services ?? null) as { service: string; trigger_in?: number | null }[] | null)} />{!contracts.find((k) => k.status === 'accepted' && k.season === standing?.inForce) && s.active && canEdit ? <ButtonA size="sm" href="#quote" data-testid="make-quote">Make a quote</ButtonA> : null}</div>
        <p className="mt-1 text-xs text-muted">{SERVICES_FROM}</p>
      </section>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="space-y-3 lg:col-span-2"><fieldset disabled={!canEdit} className={canEdit ? 'contents' : 'view-only contents'}><SiteEditor site={JSON.parse(JSON.stringify(s))} pins={JSON.parse(JSON.stringify(pins))} layers={tiles.layers()} /></fieldset><SiteWalk siteId={s.id} canEdit={canEdit} tz={ctx.tenant.timezone} season={quotingSeason(new Date(), ctx.tenant.timezone)} items={walk.map((w) => ({ id: w.id, season: w.season, kind: w.kind, note: w.note, has_photo: Boolean(w.photo_path), taken_at: w.taken_at }))} /><RationAreas siteId={s.id} canEdit={canEdit} initial={(await rationAreas([s.id])).get(s.id) ?? []} /></div>
        <div className="space-y-4">
        {await (async () => { const r = (await asUser(ctx, (tx) => seasonTerms(tx, ctx.tenant.timezone))).rows.find((x) => x.site_id === s.id); return r ? <p className="mb-2 rounded-md bg-tint p-2 text-sm" data-testid="site-season-terms">This season: {r.included ? `${r.pushes} of ${r.included} included pushes used` : `${r.pushes} pushes`}{r.minimum_cents ? `, ${money(r.billed_cents)} billed of the ${money(r.minimum_cents)} minimum` : ''}.</p> : null; })()}<ContractList contracts={JSON.parse(JSON.stringify(contracts.map((k, n) => ({ id: k.id, status: k.status, season: k.season, services: k.services, salt_pricing: k.salt_pricing, accepted_name: k.accepted_name, accepted_at: k.accepted_at, created_at: k.created_at, office: k.office_recorded ? officeRecordText({ office_method: k.office_method, office_recorded_by: recorders.get(k.office_recorded_by ?? '') ?? null, accepted_at: k.accepted_at, accepted_name: k.accepted_name }, ctx.tenant.timezone) : null, lots: k.quote_token_hash ? waitingOnLink.get(k.quote_token_hash) ?? 1 : 1, installments_billed: k.installments_billed, quote_url: quoteUrl(k), quote_share: quoteUrl(k) ? quoteShare(ctx.tenant.name, quoteUrl(k)!, c.phone_e164) : null, decline_reason: k.decline_reason, prior: priors[n], in_force: k.id === inForceId && (contracts.filter((x) => x.status === 'accepted').length > 1 || standing?.tone === 'amber') }))))} canEdit={canEdit} canRecord={ctx.role === 'owner'} tz={ctx.tenant.timezone} customer={c.name} pdf={pdf} />
        {/* A retired lot can't be quoted; restore it first. */}
        {/* With a signed contract in force, a new quote is the rare case: one line until wanted (UX pass, Nov 23). */}
        {s.active && canEdit ? <div id="quote" className="scroll-mt-20"><Fold folded={Boolean(inForceId)} label="Send a new quote" hash="quote" testId="quote-fold"><NewQuote siteId={s.id} defaultSeason={quotingSeason(new Date(), ctx.tenant.timezone)} saltCents={((ctx.tenant.rate_card as { salt_bag_cents?: number }).salt_bag_cents) ?? 1800} signedSeasons={contracts.filter((k) => k.status === 'accepted').map((k) => k.season)} defaultTrigger={await defaultTrigger(ctx.tenantId)} suggested={suggested} /></Fold></div> : null}
        </div>
      </div>
      {/* Retiring a lot is rare and final-feeling, so it sits at the very end, not between everyday sections. */}
      <div className="mt-8 border-t border-line-faint pt-4"><RetireSite siteId={s.id} customerId={c.id} active={Boolean(s.active)} canEdit={canEdit} /></div>
    </>
  );
}
