import { quoteCreate } from '@flake/contracts';
import { DEFAULT_RATE_CARD, suggestPrice, type RateCard } from '@flake/core/quote';
import { quotingSeason } from '@flake/core/time';
import { and, customer, eq, inArray, site, sql } from '@flake/db';
import { z } from 'zod';
import { asUser, requireApi } from '@/lib/auth';
import { parseJson, route } from '@/lib/http';
import { measureSite } from '@/lib/measure';
import { createQuote } from '@/lib/quotes';
import { defaultTrigger } from '@/lib/triggers';

export const maxDuration = 60;

const body = z.object({ site_ids: z.array(z.uuid()).min(1).max(300) });

/**
 * Link-only quotes for many lots at once, at the rate card price for each lot's area (issue 217). For a list just
 * imported: nothing is sent, and a customer's lots share one link. Lots that already have a quote waiting or a signed
 * contract this season are left alone.
 */
export const POST = route(async (req) => {
  const ctx = await requireApi('dispatcher');
  const { site_ids } = await parseJson(req, body);
  const season = quotingSeason(new Date(), ctx.tenant.timezone);
  const card = (Object.keys(ctx.tenant.rate_card as object).length ? ctx.tenant.rate_card : DEFAULT_RATE_CARD) as RateCard;
  const trigger = await defaultTrigger(ctx.tenantId);
  const lots = await asUser(ctx, (tx) => tx.select({ id: site.id, label: site.label, address: site.address, lat: site.lat, lon: site.lon, kind: customer.kind, customer_id: site.customer_id, customer: customer.name, sqft: sql<number | null>`coalesce(${site.area_confirmed_sqft}, ${site.area_estimate_sqft})` })
    .from(site).innerJoin(customer, eq(customer.id, site.customer_id))
    .where(and(inArray(site.id, site_ids), eq(site.active, true), sql`not exists (select 1 from contract k where k.site_id = ${site.id} and k.season = ${season} and k.status in ('draft', 'sent', 'accepted'))`)));
  // A lot never measured (an imported list) would price at 0 sq ft, which is the minimum for every lot however big.
  // Measure it first, the way the add-customer wizard does, a few at a time and each within 8 s. A lot that still has no
  // size gets the minimum and is listed back, so the office checks it before sending (Devin walk, Dec 2).
  const unsized: { site_id: string; customer: string; label: string }[] = [];
  const todo = lots.filter((l) => !l.sqft);
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(async (l) => {
      const sqft = await Promise.race([
        measureSite(Number(l.lat), Number(l.lon), l.kind === 'residential' ? 'residential' : 'commercial', l.address).then((m) => m.estimateSqft ?? null).catch(() => null),
        new Promise<null>((done) => setTimeout(() => done(null), 8000)),
      ]);
      if (sqft && sqft > 0) {
        l.sqft = Math.round(sqft);
        await asUser(ctx, (tx) => tx.update(site).set({ area_estimate_sqft: l.sqft }).where(and(eq(site.id, l.id), sql`${site.area_confirmed_sqft} is null and ${site.area_estimate_sqft} is null`)));
      } else unsized.push({ site_id: l.id, customer: l.customer, label: l.label });
    }));
  }
  const byCustomer = new Map<string, { customer_id: string; name: string; url: string; share: unknown; lots: number }>();
  for (const l of lots) {
    const price = suggestPrice({ sqft: Number(l.sqft ?? 0) }, card).per_push_cents;
    const q = await createQuote(ctx, quoteCreate.parse({ site_id: l.id, season, services: [{ service: 'plow', trigger_in: trigger, pricing: { type: 'per_push', amount_cents: price } }], salt_pricing: null, send: false }));
    byCustomer.set(l.customer_id, { customer_id: l.customer_id, name: l.customer, url: q.url, share: q.share, lots: q.lots });
  }
  return { season, quoted: lots.length, skipped: site_ids.length - lots.length, min_price_cents: suggestPrice({ sqft: 0 }, card).per_push_cents, unsized, customers: [...byCustomer.values()].sort((a, b) => a.name.localeCompare(b.name)) };
});
