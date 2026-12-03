import { and, asService, contract, customer, desc, eq, gt, inArray, installment_invoice, isNotNull, lt, ne, notInArray, or, serviceDb, site, site_pin, sms_consent, sql, tenant, withUser } from '@flake/db';
import { logoUrl } from './logo';
import { billedBy, paymentText, type PriorBilled } from './scope';
import { CUSTOMER_CONSENT_TEXT } from '@flake/core/messages';
import { quoteAccept, quoteCreate, quoteDecline } from '@flake/contracts';
import { z } from 'zod';
import { phone } from './client';
import { addDays, todayIn, zonedTime } from '@flake/core/time';
import { quoteShare } from './share';
import { baseUrl, emailConfigured } from './env';
import { HttpError } from './http';
import { notifyOffice, plainText, queueNotify, shortLink } from './messaging';
import { getProviders } from './providers';
import { handleStripeEvent } from './billing';
import { putBlob, signedUrl } from './blob';
import { decryptToken, encryptToken, hashToken, newToken } from './tokens';
import type { Ctx } from './storms';

export const DEFAULT_TERMS = `Service starts when snowfall reaches the trigger listed above for each service (with any measurable snow where it says so), as measured on site or from the weather records kept for this property. The contractor keeps a dated record of each visit. The client will keep the property accessible and mark obstacles before the first snowfall. Either party may end this agreement with 14 days written notice. Payment terms: as stated on each invoice.`;

export async function createQuote(ctx: Ctx, input: z.infer<typeof quoteCreate>) {
  let token = newToken();
  const row = await withUser(ctx.userId, async (tx) => {
    const [st] = await tx.select().from(site).where(eq(site.id, input.site_id));
    if (!st) throw new HttpError(404, 'Site not found');
    if (!st.active) throw new HttpError(409, 'This site was retired. Add it again to quote it.', 'site_retired');
    // Only the server writes a quote's token hash and, later, its acceptance (issue 8). A new quote for a lot and season
    // takes the place of any earlier one still waiting for an answer, so the customer can't sign an older, different price.
    const [c] = await asService(tx, ctx.tenantId, async () => {
      await tx.update(contract).set({ status: 'void' }).where(and(eq(contract.tenant_id, ctx.tenantId), eq(contract.site_id, input.site_id), eq(contract.season, input.season), inArray(contract.status, ['draft', 'sent'])));
      // One quote per customer and season (issue 101): a lot quoted while another of theirs still waits for a signature
      // joins that quote's link, so the customer signs once for all of them. A link they already have keeps working.
      const [waiting] = await tx.select({ enc: contract.quote_token_enc }).from(contract).innerJoin(site, eq(site.id, contract.site_id))
        .where(and(eq(contract.tenant_id, ctx.tenantId), eq(site.customer_id, st.customer_id), eq(site.active, true), eq(contract.season, input.season), inArray(contract.status, ['draft', 'sent']), isNotNull(contract.quote_token_enc)))
        .orderBy(desc(contract.created_at)).limit(1);
      if (waiting?.enc) token = decryptToken(waiting.enc);
      return tx.insert(contract).values({
      tenant_id: ctx.tenantId, site_id: input.site_id, season: input.season, services: input.services, salt_pricing: input.salt_pricing ?? null,
      terms_md: input.terms_md ?? DEFAULT_TERMS, status: input.send ? 'sent' : 'draft', quote_token_hash: hashToken(token), quote_token_enc: encryptToken(token),
      }).returning();
    });
    const [cust] = await tx.select().from(customer).where(eq(customer.id, st.customer_id));
    const [t] = await tx.select().from(tenant).where(eq(tenant.id, ctx.tenantId));
    const lots = await asService(tx, ctx.tenantId, () => tx.select({ id: contract.id }).from(contract).where(and(eq(contract.tenant_id, ctx.tenantId), eq(contract.quote_token_hash, hashToken(token)), inArray(contract.status, ['draft', 'sent']))));
    return { contract: c!, customer: cust!, tenant: t!, lots: lots.length };
  });
  const url = `${baseUrl()}/q/${token}`;
  if (input.send) {
    const link = await shortLink(ctx.tenantId, `/q/${token}`);
    await queueNotify(row.tenant.id, { phone: row.customer.phone_e164, email: row.customer.email }, { template: 'quote', vars: { link }, subject: `${row.tenant.name}: your snow service quote`, key: `quote:${row.contract.id}`, related: { contract_id: row.contract.id } });
  }
  // Whether this quote went out by email now (issue 152): only when it was sent, to a customer with an address.
  return { contract: row.contract, url, token, lots: row.lots, share: quoteShare(row.tenant.name, url, row.customer.phone_e164, row.lots), emailed: Boolean(input.send && row.customer.email && emailConfigured() && row.tenant.outbound_enabled), sending_off: !row.tenant.outbound_enabled };
}

/**
 * Every lot on a quote link (issue 101), newest first. A lot whose quote was replaced or voided drops off; the link is
 * dead only when none is left. The first lot stands for the quote where one is needed (company, customer).
 */
async function byToken(token: string) {
  const rows = await serviceDb().select({ contract, site, customer, tenant }).from(contract)
    .innerJoin(site, eq(site.id, contract.site_id)).innerJoin(customer, eq(customer.id, site.customer_id)).innerJoin(tenant, eq(tenant.id, contract.tenant_id))
    .where(eq(contract.quote_token_hash, hashToken(token))).orderBy(desc(contract.created_at));
  if (!rows.length) throw new HttpError(404, 'This quote is no longer available', 'quote_dead');
  const lots: typeof rows = [];
  for (const r of rows) if (r.contract.status !== 'void' && (r.contract.status === 'accepted' || !(await newerQuote(r.contract)))) lots.push(r);
  if (!lots.length) {
    const row = rows[0]!;
    if (await newerQuote(row.contract)) throw new HttpError(410, `${row.tenant.name} sent you a newer quote for ${row.site.label}. Open the link in their latest message.`, 'quote_replaced');
    // Voided by the office, or withdrawn when the lot was retired: say so, and who to ask, instead of a bare 404.
    if (rows.every((r) => r.contract.status === 'void')) throw new HttpError(410, `${row.tenant.name} withdrew this quote. Contact them if you still want snow service${row.tenant.contact_phone ? ` at ${phone(row.tenant.contact_phone)}` : ''}.`, 'quote_withdrawn');
    throw new HttpError(404, 'This quote is no longer available', 'quote_dead');
  }
  return { ...lots[0]!, lots };
}

/** A later quote or agreement for the same lot and season that is still live. An older link then can't be signed. */
async function newerQuote(c: typeof contract.$inferSelect) {
  const [n] = await serviceDb().select({ id: contract.id }).from(contract)
    .where(and(eq(contract.tenant_id, c.tenant_id), eq(contract.site_id, c.site_id), eq(contract.season, c.season), ne(contract.status, 'void'), gt(contract.created_at, c.created_at!))).limit(1);
  return Boolean(n);
}

/**
 * Seasonal installments already billed for this lot and season under earlier agreements (issue 156), so a re-sign's
 * quote, PDF and lot page say what is left to bill. Null when nothing was billed before, or the price isn't seasonal.
 */
export async function priorBilled(c: Pick<typeof contract.$inferSelect, 'id' | 'tenant_id' | 'site_id' | 'season' | 'created_at' | 'services'>): Promise<PriorBilled | null> {
  if (!(c.services as { pricing?: { type?: string } }[]).some((x) => x.pricing?.type === 'seasonal')) return null;
  const db = serviceDb();
  const earlier = await db.select({ id: contract.id, n: contract.installments_billed }).from(contract)
    .where(and(eq(contract.tenant_id, c.tenant_id), eq(contract.site_id, c.site_id), eq(contract.season, c.season), ne(contract.id, c.id), lt(contract.created_at, c.created_at!), inArray(contract.status, ['accepted', 'void'])));
  if (!earlier.length) return null;
  const [{ cents }] = await db.select({ cents: sql<number>`coalesce(sum(${installment_invoice.amount_cents}), 0)::int` }).from(installment_invoice)
    .where(and(eq(installment_invoice.tenant_id, c.tenant_id), inArray(installment_invoice.contract_id, earlier.map((e) => e.id)))) as [{ cents: number }];
  const count = Math.max(0, ...earlier.map((e) => e.n));
  return cents > 0 || count > 0 ? { cents, count } : null;
}

/** What the customer page shows. Nothing here is Flake's fee or anything internal. */
export async function getQuote(token: string) {
  const r = await byToken(token);
  const view = async (c: typeof contract.$inferSelect) => ({ id: c.id, season: c.season, services: c.services, salt_pricing: c.salt_pricing, terms_md: c.terms_md, status: c.status, accepted_at: c.accepted_at, accepted_name: c.accepted_name, declined_at: c.declined_at, prior: await priorBilled(c) });
  // What the customer is buying, on a map: the plowed area, the walks' length and the marked spots. Pin notes stay
  // with the crew; only what each pin marks is shown.
  const pins = await serviceDb().select({ site_id: site_pin.site_id, kind: site_pin.kind, lat: site_pin.lat, lon: site_pin.lon }).from(site_pin)
    .where(and(eq(site_pin.tenant_id, r.tenant.id), inArray(site_pin.site_id, r.lots.map((l) => l.site.id))));
  const lotView = (s: typeof site.$inferSelect) => ({
    label: s.label, address: s.address, area_sqft: s.area_confirmed_sqft ?? s.area_estimate_sqft, walk_lf: s.walk_lf, lat: s.lat, lon: s.lon, polygons: s.polygons,
    pins: pins.filter((p) => p.site_id === s.id && p.lat !== null && p.lon !== null).map((p) => ({ kind: p.kind, lat: p.lat!, lon: p.lon! })),
  });
  return {
    company: r.tenant.name,
    company_logo: logoUrl(r.tenant),
    // So a customer with a question can reach the company from the quote (customer-and-driver pass, Nov 23).
    company_phone: r.tenant.contact_phone ?? null,
    company_email: r.tenant.contact_email ?? null,
    lots: await Promise.all([...r.lots].reverse().map(async (l) => ({ site: lotView(l.site), contract: await view(l.contract) }))),
    customer: { name: r.customer.name, email: r.customer.email, phone: r.customer.phone_e164, billing_mode: r.customer.billing_mode },
    site: lotView(r.site),
    contract: { id: r.contract.id, season: r.contract.season, services: r.contract.services, salt_pricing: r.contract.salt_pricing, terms_md: r.contract.terms_md, status: r.contract.status, accepted_at: r.contract.accepted_at, accepted_name: r.contract.accepted_name, declined_at: r.contract.declined_at },
    consent_text: CUSTOMER_CONSENT_TEXT(r.tenant.name),
    payments_ready: Boolean(r.tenant.stripe_account_id && r.tenant.stripe_charges_enabled),
    pay_instructions: r.tenant.pay_instructions,
    // The company's salt surcharge, in one sentence on the quote (issue 232).
    salt_surcharge: await (await import('./salt-policy')).surchargeFor(r.tenant.id),
    has_payment_method: Boolean(r.customer.stripe_payment_method_id),
  };
}

/**
 * Stores name, IP and time, records consent, and keeps a PDF snapshot of what was accepted. One signature accepts every
 * lot on the link (issue 101), each with its own agreement and PDF.
 */
export async function acceptQuote(token: string, input: z.infer<typeof quoteAccept>, ip: string | null) {
  const b = await byToken(token);
  const at = new Date().toISOString();
  const results: string[] = [];
  for (const lot of b.lots) if (lot.contract.status !== 'accepted') results.push(await acceptLot(lot, input, ip, at));
  if (!results.includes('took')) {
    if (results.length && results.every((x) => x === 'void')) throw new HttpError(404, 'This quote is no longer available', 'quote_dead');
    return { already: true };
  }
  const db = serviceDb();
  const r = b;
  const phone = input.phone_e164 ?? r.customer.phone_e164;
  await db.update(customer).set({ notify_sms: input.consentSms && Boolean(phone), notify_email: input.consentEmail, phone_e164: phone }).where(and(eq(customer.id, r.customer.id), eq(customer.tenant_id, r.tenant.id)));
  if (input.consentSms && phone) {
    await db.insert(sms_consent).values({ tenant_id: r.tenant.id, phone_e164: phone, party: 'customer', opted_in_at: at, opted_in_source: 'quote_page' })
      .onConflictDoUpdate({ target: [sms_consent.tenant_id, sms_consent.phone_e164], set: { opted_in_at: at, opted_in_source: 'quote_page', opted_out_at: null } });
  }
  return { already: false };
}

type Lot = Awaited<ReturnType<typeof byToken>>['lots'][number];

async function acceptLot(r: Lot, input: z.infer<typeof quoteAccept>, ip: string | null, at: string): Promise<'took' | 'void' | 'already'> {
  const db = serviceDb();
  const { renderContractPdf } = await import('@flake/providers/pdf');
  const pdf = await renderContractPdf({ company: r.tenant.name, customer: r.customer.name, site: `${r.site.label}, ${r.site.address}`, season: r.contract.season, services: r.contract.services, prior: await priorBilled(r.contract), payment: paymentText(r.customer.billing_mode, r.tenant.name, Boolean(r.tenant.stripe_account_id && r.tenant.stripe_charges_enabled), billedBy([r.contract]), r.tenant.pay_instructions), terms: r.contract.terms_md, acceptance: { name: input.name, at, ip }, timezone: r.tenant.timezone });
  // Its own file per acceptance, so a second tap that loses the race below can't overwrite the signed copy.
  const pdfPath = `${r.tenant.id}/${r.contract.id}-${Date.parse(at)}.pdf`;
  await putBlob('contracts', pdfPath, pdf, 'application/pdf', { upsert: true });
  // Only the first acceptance counts, and a quote voided meanwhile stays void.
  const took = await db.update(contract).set({ status: 'accepted', accepted_at: at, accepted_name: input.name, accepted_ip: ip && isIp(ip) ? ip : null, pdf_path: pdfPath })
    .where(and(eq(contract.id, r.contract.id), eq(contract.tenant_id, r.tenant.id), notInArray(contract.status, ['accepted', 'void']))).returning({ id: contract.id });
  if (!took.length) {
    const [now] = await db.select({ status: contract.status }).from(contract).where(eq(contract.id, r.contract.id));
    return now?.status === 'void' ? 'void' : 'already';
  }
  await replaceOlder(r.tenant.id, r.contract);
  return 'took';
}

/**
 * A new signature for the same lot and season replaces the old agreement, so only one price is in force. Seasonal
 * installments already billed on it carry over, so a re-sign doesn't start the schedule again (issue 10). Invoices
 * already sent on the old agreement stay owed. Any other quote still waiting for the lot and season is withdrawn, so
 * the customer can't sign a second price later (issue 113).
 */
async function replaceOlder(tenantId: string, c: Pick<typeof contract.$inferSelect, 'id' | 'site_id' | 'season'>) {
  const db = serviceDb();
  const same = and(eq(contract.tenant_id, tenantId), eq(contract.site_id, c.site_id), eq(contract.season, c.season), ne(contract.id, c.id));
  const replaced = await db.update(contract).set({ status: 'void' }).where(and(same, eq(contract.status, 'accepted'))).returning({ billed: contract.installments_billed });
  await db.update(contract).set({ status: 'void' }).where(and(same, inArray(contract.status, ['draft', 'sent'])));
  const carried = Math.max(0, ...replaced.map((x) => x.billed));
  if (carried) await db.update(contract).set({ installments_billed: carried }).where(eq(contract.id, c.id));
}

export const OFFICE_METHODS = ['paper', 'phone', 'email', 'in_person'] as const;
export const officeAgreement = z.object({
  name: z.string().trim().min(1, 'Say who agreed.').max(200),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick the date they agreed.'),
  method: z.enum(OFFICE_METHODS),
  confirm: z.literal(true, { message: "Tick the box to say you have the customer's agreement to these terms." }),
});

/** A signed page the office kept: JPEG, PNG or PDF, up to 10 MB, checked by its bytes. */
export function signedPageFile(bytes: Uint8Array, type: string): 'jpg' | 'png' | 'pdf' {
  if (bytes.length > 10_000_000) throw new HttpError(413, 'That file is over 10 MB.', 'too_big');
  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' } as Record<string, 'jpg' | 'png' | 'pdf'>)[type];
  const real = ext === 'pdf' ? bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 : ext === 'jpg' ? bytes[0] === 0xff && bytes[1] === 0xd8 : ext === 'png' ? bytes[0] === 0x89 && bytes[1] === 0x50 : false;
  if (!ext || !real) throw new HttpError(422, 'Upload a photo (JPEG or PNG) or a PDF of the signed page.', 'bad_type');
  return ext;
}

/**
 * The customer agreed on paper, by phone, by email or in person, and the office records it (issue 246). The quote
 * becomes a signed contract exactly like an online signature, so the lot triggers and bills, but every place that
 * describes it says the office recorded it. Every lot waiting on the same quote link goes together, as one online
 * signature would (issue 101). Nothing is sent to the customer.
 */
export async function recordAgreement(ctx: Ctx & { email?: string | null }, contractId: string, input: z.infer<typeof officeAgreement>, upload: { bytes: Uint8Array; type: string } | null) {
  const db = serviceDb();
  // Read as the signed-in user, so a contract from another company is simply not found.
  const [mine] = await withUser(ctx.userId, (tx) => tx.select({ id: contract.id, hash: contract.quote_token_hash, status: contract.status }).from(contract).where(eq(contract.id, contractId)));
  if (!mine) throw new HttpError(404, 'Contract not found');
  if (mine.status === 'accepted') throw new HttpError(409, 'This contract is already signed.', 'already_signed');
  if (mine.status !== 'sent' && mine.status !== 'draft') throw new HttpError(409, mine.status === 'declined' ? 'The customer declined this quote. Send a new one, then record it.' : 'This quote is void. Send a new one, then record it.', 'not_waiting');
  const rows = await db.select({ contract, site, customer, tenant }).from(contract)
    .innerJoin(site, eq(site.id, contract.site_id)).innerJoin(customer, eq(customer.id, site.customer_id)).innerJoin(tenant, eq(tenant.id, contract.tenant_id))
    .where(and(eq(contract.tenant_id, ctx.tenantId), inArray(contract.status, ['draft', 'sent']), mine.hash ? or(eq(contract.id, contractId), eq(contract.quote_token_hash, mine.hash)) : eq(contract.id, contractId)));
  const lots = rows.filter((r) => r.site.active || r.contract.id === contractId);
  if (!lots.some((r) => r.contract.id === contractId)) throw new HttpError(409, 'This quote is no longer waiting.', 'not_waiting');
  const tz = lots[0]!.tenant.timezone;
  const today = todayIn(tz);
  if (input.date > today) throw new HttpError(422, "The date they agreed can't be in the future.", 'future_date');
  if (input.date < addDays(today, -400)) throw new HttpError(422, 'That date is more than a year ago. Send a new quote instead.', 'old_date');
  // Today: now, so a storm already running counts it from this moment. An earlier day: noon that day, local time.
  const at = (input.date === today ? new Date() : zonedTime(input.date, '12:00', tz)).toISOString();
  const now = new Date().toISOString();
  let uploadPath: string | null = null;
  if (upload) {
    const ext = signedPageFile(upload.bytes, upload.type);
    uploadPath = `${ctx.tenantId}/signed/${contractId}-${Date.now()}.${ext}`;
    await putBlob('contracts', uploadPath, upload.bytes, upload.type);
  }
  const by = ctx.email ?? null;
  const { renderContractPdf } = await import('@flake/providers/pdf');
  let took = 0;
  for (const r of lots) {
    const pdf = await renderContractPdf({ company: r.tenant.name, customer: r.customer.name, site: `${r.site.label}, ${r.site.address}`, season: r.contract.season, services: r.contract.services, prior: await priorBilled(r.contract), payment: paymentText(r.customer.billing_mode, r.tenant.name, Boolean(r.tenant.stripe_account_id && r.tenant.stripe_charges_enabled), billedBy([r.contract]), r.tenant.pay_instructions), terms: r.contract.terms_md, acceptance: { name: input.name, at, ip: null, office: { method: input.method, by } }, timezone: tz });
    const pdfPath = `${r.tenant.id}/${r.contract.id}-${Date.now()}.pdf`;
    await putBlob('contracts', pdfPath, pdf, 'application/pdf', { upsert: true });
    const done = await db.update(contract).set({
      status: 'accepted', accepted_at: at, accepted_name: input.name, accepted_ip: null, pdf_path: pdfPath,
      office_recorded: true, office_method: input.method, office_recorded_by: ctx.userId, office_recorded_at: now, office_upload_path: uploadPath,
    }).where(and(eq(contract.id, r.contract.id), eq(contract.tenant_id, ctx.tenantId), inArray(contract.status, ['draft', 'sent']))).returning({ id: contract.id });
    if (!done.length) continue;
    took++;
    await replaceOlder(ctx.tenantId, r.contract);
  }
  if (!took) throw new HttpError(409, 'This quote changed while you were recording it. Reload and try again.', 'changed');
  return { recorded: took, lots: lots.map((r) => r.site.label) };
}

/**
 * The customer turns the quote down (issue 59). The office hears about it at once, and the quote shows as declined on
 * the site page instead of waiting forever. The customer can still accept later from the same link if they change their
 * mind; a signed or voided quote can't be declined.
 */
export async function declineQuote(token: string, input: z.infer<typeof quoteDecline>) {
  const b = await byToken(token);
  if (b.lots.every((l) => l.contract.status === 'accepted')) throw new HttpError(409, 'This quote is already accepted. Call the company to change it.', 'already_accepted');
  // Every lot still waiting on this link is declined together (issue 101).
  const open = b.lots.filter((l) => l.contract.status === 'draft' || l.contract.status === 'sent');
  if (!open.length) return { already: true };
  const took = await serviceDb().update(contract).set({ status: 'declined', declined_at: new Date().toISOString(), decline_reason: input.reason || null })
    .where(and(inArray(contract.id, open.map((l) => l.contract.id)), eq(contract.tenant_id, b.tenant.id), inArray(contract.status, ['draft', 'sent']))).returning({ id: contract.id });
  if (!took.length) return { already: true };
  const gone = open.filter((l) => took.some((x) => x.id === l.contract.id));
  const r = gone[0]!;
  await notifyOffice(r.tenant, {
    // A short subject of Flake's own; the customer's note, as plain text, only in the body (issue 70).
    subject: `${r.customer.name} declined a quote`,
    headline: `${r.customer.name} declined the ${r.contract.season} quote for ${gone.map((l) => l.site.label).join(', ')}.${input.reason ? ` Their note: "${plainText(input.reason)}"` : ''}`,
    link: `${baseUrl()}/sites/${r.site.id}`,
    key: `quote_declined:${r.contract.id}`,
    related: { site_id: r.site.id },
  });
  return { already: false };
}

/**
 * A quote's link is stored only as a hash, so it can't be shown again. Resending makes a new link, sends it, and the
 * old one stops working. A signed contract isn't resent; its PDF is on the site page.
 */
export async function resendQuote(ctx: Ctx, contractId: string) {
  const token = newToken();
  const row = await withUser(ctx.userId, async (tx) => {
    const [c] = await tx.select().from(contract).where(eq(contract.id, contractId));
    if (!c) throw new HttpError(404, 'Contract not found');
    if (!['draft', 'sent'].includes(c.status)) throw new HttpError(409, c.status === 'accepted' ? 'This contract is already signed.' : c.status === 'declined' ? 'The customer declined this quote. Send a new one.' : 'This quote is void. Send a new one.', 'not_resendable');
    const [st] = await tx.select().from(site).where(eq(site.id, c.site_id));
    if (!st?.active) throw new HttpError(409, 'This site is retired. Restore it to quote it.', 'site_retired');
    const [cust] = await tx.select().from(customer).where(eq(customer.id, st.customer_id));
    const [t] = await tx.select().from(tenant).where(eq(tenant.id, ctx.tenantId));
    // The other lots on the same link move to the new one with it (issue 101), so the customer still signs once.
    const same = c.quote_token_hash ? or(eq(contract.id, c.id), eq(contract.quote_token_hash, c.quote_token_hash)) : eq(contract.id, c.id);
    await asService(tx, ctx.tenantId, () => tx.update(contract).set({ status: 'sent', quote_token_hash: hashToken(token), quote_token_enc: encryptToken(token) }).where(and(same, eq(contract.tenant_id, ctx.tenantId), inArray(contract.status, ['draft', 'sent']))));
    return { contract: c, customer: cust!, tenant: t! };
  });
  const link = await shortLink(ctx.tenantId, `/q/${token}`);
  await queueNotify(row.tenant.id, { phone: row.customer.phone_e164, email: row.customer.email }, { template: 'quote', vars: { link }, subject: `${row.tenant.name}: your snow service quote`, key: `quote:${row.contract.id}:${hashToken(token).slice(0, 12)}`, related: { contract_id: row.contract.id } });
  const url = `${baseUrl()}/q/${token}`;
  return { url, share: quoteShare(row.tenant.name, url, row.customer.phone_e164) };
}

/** The link to a quote still waiting for a signature, sent or handed over as a link only (issue 92). */
export function quoteUrl(c: { status: string; quote_token_enc: string | null }) {
  return (c.status === 'sent' || c.status === 'draft') && c.quote_token_enc ? `${baseUrl()}/q/${decryptToken(c.quote_token_enc)}` : null;
}

const isIp = (s: string) => /^[0-9a-fA-F:.]+$/.test(s);

export async function contractPdfUrl(tenantId: string, path: string) {
  return path.startsWith(`${tenantId}/`) ? signedUrl('contracts', path) : null;
}

/** SetupIntent on the connected account so the charge later belongs to the plow company. */
export async function createQuoteSetupIntent(token: string) {
  const r = await byToken(token);
  if (!r.tenant.stripe_account_id || !r.tenant.stripe_charges_enabled) throw new HttpError(409, 'This company has not connected payments yet', 'not_connected');
  const { payments } = await getProviders();
  const { customerId } = await payments.ensureCustomer(r.tenant.stripe_account_id, { existingId: r.customer.stripe_customer_id, email: r.customer.email, name: r.customer.name, tenantId: r.tenant.id, customerId: r.customer.id });
  if (customerId !== r.customer.stripe_customer_id) await serviceDb().update(customer).set({ stripe_customer_id: customerId }).where(eq(customer.id, r.customer.id));
  const si = await payments.createSetupIntent(r.tenant.stripe_account_id, customerId, { tenant_id: r.tenant.id, customer_id: r.customer.id });
  return { clientSecret: si.clientSecret, publishableKey: si.publishableKey, stripeAccount: r.tenant.stripe_account_id, mock: si.mock };
}

/** Mock mode only: stands in for the Payment Element. Card ending 0002 stores a method that will decline. */
export async function mockConfirmSetup(token: string, input: { card?: string; bank?: boolean }) {
  const r = await byToken(token);
  const { payments } = await getProviders();
  if (!payments.isMock) throw new HttpError(404, 'Not found');
  const pm = input.bank ? 'pm_mock_bank' : `pm_mock_${(input.card ?? '4242').slice(-4)}`;
  await handleStripeEvent({
    id: `evt_mock_seti_${r.customer.id}_${pm}`,
    type: 'setup_intent.succeeded',
    account: r.tenant.stripe_account_id ?? undefined,
    data: { object: { id: `seti_mock_${r.customer.id}`, customer: r.customer.stripe_customer_id, payment_method: pm, metadata: { tenant_id: r.tenant.id, customer_id: r.customer.id } } },
  });
  return { payment_method: pm };
}

/** The email of each member who recorded an agreement (issue 246), for the words "recorded by the office ... by". */
export async function recorderEmails(ids: (string | null)[]): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (!list.length) return new Map();
  const rows = (await serviceDb().execute(sql`select id, email from auth.users where id in (${sql.join(list.map((x) => sql`${x}::uuid`), sql`, `)})`)) as unknown as { id: string; email: string | null }[];
  return new Map(rows.filter((r) => r.email).map((r) => [r.id, r.email!]));
}

/** How many lots are still waiting on each quote link (issue 101), so "Mark signed" can say it covers them all. */
export async function waitingLots(tenantId: string, hashes: (string | null)[]): Promise<Map<string, number>> {
  const list = [...new Set(hashes.filter((x): x is string => Boolean(x)))];
  if (!list.length) return new Map();
  const rows = await serviceDb().select({ hash: contract.quote_token_hash, n: sql<number>`count(*)::int` }).from(contract).innerJoin(site, eq(site.id, contract.site_id))
    .where(and(eq(contract.tenant_id, tenantId), inArray(contract.quote_token_hash, list), inArray(contract.status, ['draft', 'sent']), eq(site.active, true))).groupBy(contract.quote_token_hash);
  return new Map(rows.map((r) => [r.hash!, r.n]));
}
