import { z } from 'zod';

/** Real coordinates only: a stray 999 from a phone or a typo would break distances and routes. */
const latN = z.number().min(-90).max(90);
const lonN = z.number().min(-180).max(180);

const cents = z.number().int().min(0).max(100_000_00);
/** A contract price: more than $0, the same rule as the site's quote form (issue 62). A free lot isn't a quote. */
const price = z.number().int().positive().max(100_000_00);
/** Every date on the company's pages is shown in this zone, so a made-up one would break them all. */
const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
const timeZone = z.string().max(64).refine(isTimeZone, 'Choose a time zone from the list');
const uuid = z.uuid();
/** People type 216-555-0123. US numbers normalize to E.164; anything else must already be in it. */
const e164 = z.preprocess((v) => {
  if (typeof v !== 'string' || v.trim().startsWith('+')) return typeof v === 'string' ? v.trim() : v;
  const digits = v.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return v;
}, z.string().regex(/^\+[1-9]\d{7,14}$/, 'Enter a full phone number with area code'));
const email = z.email();
const emptyToNull = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === '' ? null : v), schema.nullable().optional());

const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** When a lot can be plowed. Open by has to come after Not before, or nothing could meet both (issue 126). */
const serviceWindow = z.object({
  open_by: hm.optional(),
  not_before: hm.optional(),
  days: z.array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], { message: 'Days have to be mon, tue, wed, thu, fri, sat or sun.' })).max(7).transform((d) => [...new Set(d)]).optional(),
}).refine((w) => !w.open_by || !w.not_before || w.not_before < w.open_by, { message: 'Not before has to be earlier than Open by.', path: ['not_before'] });

/**
 * Depth tiers read top to bottom on the quote and are charged in depth order, so they have to agree (issue 125): each
 * depth higher than the last, and at most one open-ended "above that" tier, at the end.
 */
function tiersInOrder(tiers: { up_to_in: number | null }[]) {
  const open = tiers.findIndex((t) => t.up_to_in === null);
  if (open >= 0 && open !== tiers.length - 1) return false;
  const depths = tiers.filter((t) => t.up_to_in !== null).map((t) => t.up_to_in!);
  return depths.every((d, i) => i === 0 || d > depths[i - 1]!);
}
const TIER_ORDER_MESSAGE = 'List the tiers from the smallest depth up, each deeper than the last, with one "above that" tier at the end.';

export const pricingSchema = z.discriminatedUnion('type', [
  // Optional contract terms (issue 233): a seasonal minimum on per push, what measures the inches, a seasonal push cap.
  z.object({ type: z.literal('per_push'), amount_cents: price, season_min_cents: price.nullable().optional() }),
  z.object({
    type: z.literal('per_inch_tier'),
    tiers: z.array(z.object({ up_to_in: z.number().positive().max(120).nullable(), amount_cents: price })).min(1).max(20).refine(tiersInOrder, TIER_ORDER_MESSAGE),
    depth_source: z.enum(['driver', 'noaa']).nullable().optional(),
  }),
  z.object({ type: z.literal('per_event'), amount_cents: price }),
  z.object({ type: z.literal('seasonal'), total_cents: price, installments: z.number().int().min(1).max(12), included_pushes: z.number().int().min(1).max(500).nullable().optional(), overage_cents: price.nullable().optional() }),
  z.object({ type: z.literal('hourly'), rate_cents: price }),
]);

export const serviceKind = z.enum(['plow', 'salt', 'walks', 'haul']);
export const saltUnit = z.enum(['bag50lb', 'lb', 'ton', 'application']);

export const contractServiceSchema = z.object({
  service: serviceKind,
  trigger_in: z.number().min(0).max(48).nullable().optional(),
  pricing: pricingSchema.nullable().optional(),
});

export const saltPricingSchema = z.object({ unit: saltUnit, amount_cents: price });

const billingMode = z.enum(['card_on_file', 'ach_on_file', 'invoice_net30', 'manual']);
const customerBase = z.object({
  name: z.string().trim().min(1).max(200),
  kind: z.enum(['residential', 'commercial', 'hoa']),
  contact_name: emptyToNull(z.string().max(200)),
  phone_e164: emptyToNull(e164),
  email: emptyToNull(email),
  billing_mode: billingMode,
});
export const customerCreate = customerBase.extend({ billing_mode: billingMode.default('card_on_file') });
// Update schemas come from the base: zod 4 applies defaults even through .partial(), which would reset fields.
export const customerUpdate = customerBase.partial().extend({
  archived: z.boolean().optional(),
  /**
   * What the editor last saw in each field it changes (issue 144). A field someone else changed since is refused, so a
   * stale tab can't quietly undo a newer edit.
   */
  expected: z.partialRecord(z.enum(['name', 'kind', 'contact_name', 'phone_e164', 'email', 'billing_mode']), z.string().nullable()).optional(),
});

/** One row of a customer list pasted or uploaded as CSV. Each field is checked again when the row is saved. */
const csvText = (max: number) => z.string().trim().max(max).nullable().optional();
export const customerImportRow = z.object({
  name: z.string().trim().min(1).max(200),
  address: z.string().trim().min(5).max(300),
  label: csvText(200),
  email: csvText(254),
  phone: csvText(30),
  kind: csvText(40),
  billing: csvText(40),
});
/** A batch small enough to look up every address inside one request. */
export const customerImport = z.object({ rows: z.array(customerImportRow).min(1).max(25) });
/** One row of a crew list (issue 174). Kind and language are the spreadsheet's words, read again on the server. */
export const crewImportRow = z.object({
  name: z.string().trim().min(1).max(120),
  phone: csvText(30),
  kind: csvText(40),
  language: csvText(40),
});
export const crewImport = z.object({ rows: z.array(crewImportRow).min(1).max(50) });

const geoJsonGeom = z.object({ type: z.enum(['Polygon', 'MultiPolygon']), coordinates: z.array(z.any()) });

const siteBase = z.object({
  customer_id: uuid,
  label: z.string().trim().min(1).max(200),
  address: z.string().trim().min(1).max(300),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  parcel_id: emptyToNull(z.string().max(100)),
  parcel_county: emptyToNull(z.string().max(100)),
  area_estimate_sqft: z.number().min(0).max(50_000_000).nullable().optional(),
  area_confirmed_sqft: z.number().min(0).max(50_000_000).nullable().optional(),
  polygons: geoJsonGeom.nullable().optional(),
  walk_lf: z.number().min(0).max(1_000_000).nullable().optional(),
  priority: z.number().int().min(1).max(5),
  service_window: serviceWindow.nullable().optional(),
  notes: emptyToNull(z.string().max(4000)),
});
export const siteCreate = siteBase.extend({ priority: z.number().int().min(1).max(5).default(3) });
export const siteUpdate = siteBase.partial().extend({ active: z.literal(true).optional() });

export const pinCreate = z.object({
  site_id: uuid,
  kind: z.enum(['stake', 'pile', 'ada', 'entrance', 'hazard', 'other']),
  lat: latN.nullable().optional(),
  lon: lonN.nullable().optional(),
  note: emptyToNull(z.string().max(1000)),
});

/** A winter written like 2026-27, so renewals, installments and last-season prices can tell seasons apart. */
const season = z.string().trim().refine((v) => {
  const m = /^(\d{4})-(\d{2})$/.exec(v);
  return Boolean(m && Number(m[2]) === (Number(m[1]) + 1) % 100);
}, { message: 'Write the season like 2026-27.' });

const SERVICE_WORD: Record<string, string> = { plow: 'Plow', salt: 'Salt', walks: 'Walks', haul: 'Haul' };
/** One price per service: the same service twice would bill every visit twice (issue 125). */
const contractServices = z.array(contractServiceSchema).min(1).max(10).superRefine((list, ctx) => {
  const seen = new Set<string>();
  for (const s of list) {
    if (seen.has(s.service)) ctx.addIssue({ code: 'custom', message: `${SERVICE_WORD[s.service] ?? s.service} is listed twice. Give each service one price.` });
    seen.add(s.service);
  }
});

/** The season a new quote can be for: this one or next (issue 126). A typo like 1999-00 or 2062-63 would bill wrongly. */
export function quotableSeasons(now = new Date()): [string, string] {
  const start = now.getUTCMonth() + 1 >= 7 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  const name = (y: number) => `${y}-${String(y + 1).slice(2)}`;
  return [name(start), name(start + 1)];
}
const newSeason = season.superRefine((v, ctx) => {
  const ok = quotableSeasons();
  if (/^\d{4}-\d{2}$/.test(v) && !ok.includes(v)) ctx.addIssue({ code: 'custom', message: `Quotes are for ${ok[0]} or ${ok[1]}.` });
});

const contractBase = z.object({
  site_id: uuid,
  season,
  services: contractServices,
  salt_pricing: saltPricingSchema.nullable().optional(),
  terms_md: emptyToNull(z.string().max(20000)),
});
export const contractCreate = contractBase.extend({ season: newSeason });
export const contractUpdate = contractBase.partial().extend({ status: z.enum(['draft', 'void']).optional() });

/** The same lot twice on one route would send the truck there twice. */
const siteList = z.array(uuid).max(500).transform((ids) => [...new Set(ids)]);
const routeBase = z.object({
  name: z.string().trim().min(1).max(120),
  default_crew_id: uuid.nullable().optional(),
  default_truck_id: uuid.nullable().optional(),
  site_ids: siteList,
});
export const routeCreate = routeBase.extend({ site_ids: siteList.default([]) });
export const routeUpdate = routeBase.partial().extend({ archived: z.boolean().optional(), yard_trip: z.boolean().optional() });

export const subRateCard = z.object({
  per_visit_cents: cents.optional(),
  hourly_cents: cents.optional(),
  per_bag_cents: cents.optional(),
  flat_per_storm_cents: cents.optional(),
  flat_per_season_cents: cents.optional(),
});

const crewBase = z.object({
  name: z.string().trim().min(1).max(120),
  phone_e164: emptyToNull(e164),
  email: emptyToNull(email),
  kind: z.enum(['employee', 'sub']),
  language: z.enum(['en', 'es']),
  sub_rate_card: subRateCard.nullable().optional(),
  /** Employee pay for the payroll export (issue 170). Null clears it. */
  pay_regular_cents: cents.nullable().optional(),
  pay_ot_cents: cents.nullable().optional(),
  pay_storm_cents: cents.nullable().optional(),
  pay_holiday_cents: cents.nullable().optional(),
  payroll_id: emptyToNull(z.string().trim().max(50)),
});
export const crewCreate = crewBase.extend({ language: z.enum(['en', 'es']).default('en') });
export const crewUpdate = crewBase.partial().extend({ active: z.boolean().optional() });

export const measureRequest = z.object({ lat: latN, lon: lonN, land_use: z.enum(['residential', 'commercial']).default('commercial'), address: z.string().trim().max(300).optional() });
export const geocodeRequest = z.object({ q: z.string().trim().min(3).max(300) });

export const quoteCreate = contractCreate.extend({ send: z.boolean().default(true) });

export const stormCreate = z.object({
  name: z.string().trim().min(1).max(120),
  routeIds: z.array(uuid).max(200).transform((ids) => [...new Set(ids)]).default([]),
  /** Route id to driver. null means the office cleared the driver on purpose; a missing route uses its usual driver. */
  crewAssignments: z.record(z.string(), uuid.nullable()).default({}),
  triggerAlertId: uuid.optional(),
  /** Leave out lots already on another active storm, after the office was told which ones. */
  skipBusy: z.boolean().default(false),
  /** Only snapshot these sites from the routes; used when starting from an alert. */
  siteIds: z.array(uuid).optional(),
});

export const runStopPatch = z.object({
  storm_run_id: uuid.optional(),
  seq: z.number().int().min(0).optional(),
  status: z.enum(['skipped', 'open']).optional(),
});

export const runPatch = z.object({ crew_id: uuid.optional(), truck_id: uuid.nullable().optional() })
  .refine((b) => b.crew_id !== undefined || b.truck_id !== undefined, { message: 'Pick a driver or a truck.' });

/** Trucks, loaders and other equipment. */
export const truckKind = z.enum(['truck', 'loader', 'skid_steer', 'spreader', 'other']);
const truckBase = z.object({
  name: z.string().trim().min(1, 'Name the truck, like Truck 3.').max(120),
  kind: truckKind,
  plate: emptyToNull(z.string().trim().max(20)),
  notes: emptyToNull(z.string().trim().max(1000)),
});
export const truckCreate = truckBase.extend({ kind: truckKind.default('truck') });
export const truckUpdate = truckBase.partial().extend({ active: z.boolean().optional() });

/** A maintenance reminder on a truck (issue 161): every N meter hours, every N days, or both. */
export const maintenanceCreate = z.object({
  truck_id: uuid,
  name: z.string().trim().min(1, 'Name it, like Oil change.').max(120),
  every_hours: z.number().positive().max(10_000).nullable().optional(),
  every_days: z.number().int().positive().max(3650).nullable().optional(),
  /** The meter when it was last done, if known. */
  last_done_hours: z.number().min(0).max(100_000).nullable().optional(),
  last_done_at: z.iso.date().nullable().optional(),
}).refine((b) => Boolean(b.every_hours) || Boolean(b.every_days), { message: 'Set every so many hours, days, or both.', path: ['every_hours'] });
/** Mark done (resets it from now and the current meter), or change the interval. */
export const maintenanceUpdate = z.object({
  done: z.literal(true).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  every_hours: z.number().positive().max(10_000).nullable().optional(),
  every_days: z.number().int().positive().max(3650).nullable().optional(),
});

/** One line in a truck's log: fuel, engine or blade hours, maintenance, or a note. */
export const equipmentLogCreate = z.object({
  truck_id: uuid,
  storm_id: uuid.nullable().optional(),
  kind: z.enum(['fuel', 'hours', 'maintenance', 'note']),
  gallons: z.number().positive().max(1000).nullable().optional(),
  cost_cents: z.number().int().min(0).max(100_000_000).nullable().optional(),
  hours: z.number().min(0).max(100_000).nullable().optional(),
  note: z.string().trim().max(1000).nullable().optional(),
  at: z.iso.datetime({ offset: true }).optional(),
}).refine((b) => b.kind !== 'fuel' || Boolean(b.gallons), { message: 'Enter the gallons.', path: ['gallons'] })
  .refine((b) => b.kind !== 'hours' || b.hours != null, { message: 'Enter the meter hours.', path: ['hours'] })
  .refine((b) => !['maintenance', 'note'].includes(b.kind) || Boolean(b.note), { message: 'Say what was done.', path: ['note'] });

/** A pre-season site walk item. The photo comes as a file beside these fields. */
export const siteWalkKind = z.enum(['damage', 'pile', 'hazard', 'drain', 'note']);
export const siteWalkCreate = z.object({
  season: z.string().regex(/^\d{4}-\d{2}$/, 'Seasons are written like 2026-27.'),
  kind: siteWalkKind,
  note: z.string().trim().max(1000).optional(),
  taken_at: z.iso.datetime({ offset: true }).optional(),
  lat: latN.optional(),
  lon: lonN.optional(),
});
export const stormNotify = z.object({ siteIds: z.array(uuid).min(1), template: z.enum(['late', 'on_the_way']), time: z.string().trim().max(40).optional() })
  // "We expect to reach X by ." helps nobody (issue 148): a running-late message says when.
  .refine((b) => b.template !== 'late' || Boolean(b.time), { message: 'Pick the time you expect to get there.', path: ['time'] });
/** `discard`: the idle card and Start storm's "close it first" (issue 252): a storm with no visit at all drafts nothing. */
export const stormClose = z.object({ force: z.boolean().default(false), discard: z.boolean().default(false) });
export const stormCallOut = z.object({ time: z.string().max(40) });

export const billingRetry = z.object({ draftId: uuid });
export const billingRevise = z.object({ draftId: uuid, to: z.enum(['draft', 'void', 'paid']) });
export const billingSend = z.object({ draftId: uuid });
export const billingApprove = z.object({ draftIds: z.array(uuid).min(1).max(500) });
export const flagFix = z.discriminatedUnion('action', [
  z.object({ action: z.literal('waive'), storm_id: uuid, flag_key: z.string().max(200) }),
  z.object({ action: z.literal('skip'), storm_id: uuid, site_id: uuid }),
  /** Every lot nobody reached, in one go (issue 85). */
  z.object({ action: z.literal('skip_all'), storm_id: uuid, site_ids: z.array(uuid).min(1).max(500) }),
  z.object({ action: z.literal('replow'), storm_id: uuid, visit_id: uuid }),
  z.object({ action: z.literal('salt'), storm_id: uuid, visit_id: uuid, unit: saltUnit, qty: z.number().positive().max(10000) }),
  z.object({ action: z.literal('depth'), storm_id: uuid, site_id: uuid, depth_in: z.number().min(0).max(120) }),
  z.object({ action: z.literal('services'), storm_id: uuid, visit_id: uuid, services: z.array(serviceKind).min(1).max(4) }),
  /** A visit with an Arrive and no Done: the office enters how long the driver was there. */
  z.object({ action: z.literal('finish'), storm_id: uuid, visit_id: uuid, minutes: z.number().int().min(1).max(720), services: z.array(serviceKind).min(1).max(4) }),
  /** No visit came from the phone at all, but the lot was plowed: the office records one. */
  z.object({ action: z.literal('record'), storm_id: uuid, site_id: uuid, minutes: z.number().int().min(1).max(720), services: z.array(serviceKind).min(1).max(4) }),
]);

/** One packet covers up to two seasons. A wider range is a mistake, and its photos would not fit in one PDF. */
export const proofRequest = z.object({ siteId: uuid, from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }), incident_at: z.iso.datetime({ offset: true }).optional() })
  .refine((r) => Date.parse(r.from) < Date.parse(r.to), { message: 'The start date must be before the end date', path: ['from'] })
  .refine((r) => Date.parse(r.to) - Date.parse(r.from) <= 731 * 86_400_000, { message: 'Choose two years or less', path: ['to'] });

const baseAction = {
  client_uuid: uuid,
  at: z.iso.datetime({ offset: true }),
  run_stop_id: uuid.optional(),
};
const gps = z.object({ lat: latN, lon: lonN, acc: z.number().min(0).max(100_000).nullable().optional() }).nullable().optional();
const saltEntries = z.array(z.object({ unit: z.string().max(20), qty: z.number().min(0).max(10000) }));

export const driverAction = z.discriminatedUnion('kind', [
  z.object({ ...baseAction, kind: z.literal('enroute'), run_stop_id: uuid }),
  z.object({ ...baseAction, kind: z.literal('arrive'), run_stop_id: uuid, visit_client_uuid: uuid, gps }),
  z.object({ ...baseAction, kind: z.literal('depth'), run_stop_id: uuid, visit_client_uuid: uuid, depth_in: z.number().min(0).max(120), gps }),
  z.object({ ...baseAction, kind: z.literal('salt'), run_stop_id: uuid, visit_client_uuid: uuid, salt: saltEntries }),
  z.object({ ...baseAction, kind: z.literal('photo_meta'), run_stop_id: uuid, visit_client_uuid: uuid, photo_client_uuid: uuid, phase: z.enum(['before', 'after', 'issue']) }),
  z.object({
    ...baseAction,
    kind: z.literal('done'),
    run_stop_id: uuid,
    visit_client_uuid: uuid,
    services: z.array(z.string().max(20)).max(10),
    depth_in: z.number().min(0).max(120).nullable().optional(),
    salt: saltEntries.nullable().optional(),
    gps,
    /** Photos the phone took for this visit, which upload after this action. */
    photos_coming: z.number().int().min(0).max(10).optional(),
  }),
  z.object({
    ...baseAction,
    kind: z.literal('problem'),
    run_stop_id: uuid,
    problem: z.enum(['blocked', 'breakdown', 'skip', 'damage', 'other']),
    note: z.string().max(2000).nullable().optional(),
    voice_client_uuid: uuid.nullable().optional(),
  }),
  z.object({ ...baseAction, kind: z.literal('undo_last'), visit_client_uuid: uuid, run_stop_id: uuid }),
]);
export type DriverAction = z.infer<typeof driverAction>;

export const driverActions = z.object({ actions: z.array(driverAction).min(1).max(200) });
/** The batch shape only. Each action validates on its own, so one bad one can't block a phone's whole outbox. */
export const driverActionBatch = z.object({ actions: z.array(z.unknown()).min(1).max(200) });
export const driverPosition = z.object({ lat: latN, lon: lonN, acc: z.number().min(0).max(100_000).nullable().optional(), at: z.iso.datetime({ offset: true }) });
export const driverPhotoMeta = z.object({
  client_uuid: uuid,
  visit_client_uuid: uuid.optional(),
  phase: z.enum(['before', 'after', 'issue', 'voice']),
  taken_at: z.iso.datetime({ offset: true }).optional(),
  problem_client_uuid: uuid.optional(),
});

/** Direct-to-storage upload for full-size photos, which exceed the host's request body limit. */
/**
 * Photo formats a phone camera makes (issue 155). SVG and other script-capable types are refused: customers open these
 * photos through their records links.
 */
export const PHOTO_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/avif', 'image/gif'] as const;
export const driverPhotoUpload = z.object({
  client_uuid: uuid,
  visit_client_uuid: uuid,
  phase: z.enum(['before', 'after', 'issue']),
  taken_at: z.iso.datetime({ offset: true }).optional(),
  content_type: z.enum(PHOTO_TYPES, { error: 'Send a JPEG, PNG, WebP or HEIC photo.' }),
});

export const quoteAccept = z.object({
  name: z.string().trim().min(2).max(200),
  agree: z.literal(true),
  consentSms: z.boolean().default(false),
  consentEmail: z.boolean().default(true),
  phone_e164: emptyToNull(e164),
});
/** The customer says no on the quote page (issue 59). A reason is optional and goes to the office as written. */
export const quoteDecline = z.object({ reason: z.string().trim().max(500).nullish() });
export const mockConfirm = z.object({ card: z.string().regex(/^\d{4,19}$/).optional(), bank: z.boolean().optional() });

export const toolContract = z.object({
  company: z.string().trim().min(1).max(200),
  client: z.string().trim().min(1).max(200),
  site: z.string().trim().min(1).max(300),
  season_start: z.string().min(1).max(40),
  season_end: z.string().min(1).max(40),
  services: z.array(serviceKind).min(1),
  trigger_in: z.number().min(0).max(48),
  pricing_type: z.enum(['per_push', 'per_inch_tier', 'per_event', 'seasonal', 'hourly']),
  // Free text, like "$65 per push". A minus sign in front of an amount is a typo, never a price (issue 36).
  price_text: z.string().trim().min(1).max(500).refine((s) => !NEGATIVE_AMOUNT.test(s), "The price can't be negative."),
  salt_text: z.string().max(500).default('').refine((s) => !NEGATIVE_AMOUNT.test(s), "The salt price can't be negative."),
  insurance_text: z.string().max(2000).default(''),
  payment_terms: z.string().max(500).default('Net 30'),
  // Optional terms (issue 233): what measures the inches, and a seasonal cap or minimum, in the owner's words.
  measure: z.enum(['driver', 'noaa']).default('driver'),
  limits_text: z.string().max(500).default('').refine((s) => !NEGATIVE_AMOUNT.test(s), "The amounts can't be negative."),
  email: emptyToNull(email),
});

/** "-5", "$-5", "- $5": an amount with a minus sign in front. Hyphens between words ("per-push") don't count. */
export const NEGATIVE_AMOUNT = /(^|[^\w])-\s*\$?\s*\d|\$\s*-\s*\d/;
/** A bare amount ("65" or "$65") reads as dollars on the contract: "$65.00". Anything with words stays as typed. */
export const moneyText = (s: string) => {
  const m = /^\s*\$?\s*(\d{1,7}(?:\.\d{1,2})?)\s*$/.exec(s);
  return m ? `$${Number(m[1]).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : s.trim();
};

export const toolPrice = z.object({
  sqft: z.number().positive().max(10_000_000).optional(),
  address: z.string().max(300).optional(),
  walks_lf: z.number().min(0).max(100000).default(0),
  trigger_in: z.number().min(0).max(48).default(2),
  per_sqft_cents_per_push: z.number().min(0).max(100).optional(),
  min_push_cents: cents.optional(),
  walks_per_lf_cents: z.number().min(0).max(1000).optional(),
  season_pushes: z.number().int().min(1).max(100).optional(),
  email: emptyToNull(email),
});

export const onboardTenant = z.object({
  name: z.string().trim().min(2).max(120),
  timezone: timeZone.catch('America/New_York').default('America/New_York'),
  /** Issue 172: no company without agreeing to the Terms and the Privacy Policy. */
  agree_terms: z.literal(true, { error: 'Agree to the Terms of Service and Privacy Policy to continue' }),
});

export const tenantSettings = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  timezone: timeZone.optional(),
  business_legal_name: emptyToNull(z.string().max(200)),
  ein: z.string().regex(/^\d{2}-?\d{7}$/).optional(),
  address: z.object({ line1: z.string().max(200), city: z.string().max(100), state: z.string().max(40), zip: z.string().max(20) }).nullable().optional(),
  contact_email: emptyToNull(email),
  contact_phone: emptyToNull(e164),
  website: emptyToNull(z.url()),
  contact_name: emptyToNull(z.string().max(120)),
  /** How customers pay a bill the company collects itself: checks to, mail to, Zelle or Venmo. */
  pay_instructions: emptyToNull(z.string().trim().max(500)),
  expected_monthly_volume: z.number().int().min(1).max(1000000).optional(),
  /** The yard's street address; the server finds it on the map. Empty clears it (issue 64). */
  yard_address: z.string().trim().max(300).nullish(),
  /** The point of a suggestion the owner picked, so it isn't looked up again and can't miss (issue 79). */
  yard_point: z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }).nullish(),
  /** Pay period, workweek start, holidays and ADP company code for the payroll export (issue 170). */
  payroll: z.object({
    period: z.enum(['weekly', 'biweekly']).optional(),
    week_start: z.number().int().min(0).max(6).optional(),
    anchor: z.iso.date().optional(),
    holidays: z.array(z.iso.date()).max(40).optional(),
    adp_co_code: z.string().trim().max(10).optional(),
  }).optional(),
});
export const tollFreeSubmit = z.object({ ein: z.string().regex(/^\d{2}-?\d{7}$/, 'Use the format 12-3456789') });
export const rateCardSchema = z.object({
  per_sqft_cents_per_push: z.number().min(0).max(100),
  min_push_cents: cents,
  walks_per_lf_cents: z.number().min(0).max(1000),
  salt_bag_cents: cents,
  season_pushes: z.number().int().min(1).max(100),
  tiers: z.array(z.object({ up_to_in: z.number().positive().max(120).nullable(), multiplier: z.number().min(0.1).max(10) })).min(1).max(20).refine(tiersInOrder, TIER_ORDER_MESSAGE),
});

/** The server POSTs to this URL, so only the real browser push services are allowed. Anything else would be SSRF. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];
const pushEndpoint = z.url().max(1000).refine((u) => {
  const url = new URL(u);
  return url.protocol === 'https:' && !url.port && PUSH_HOSTS.some((h) => h.test(url.hostname));
}, 'Not a recognized push service');
export const pushSubscribe = z.object({ endpoint: pushEndpoint, keys: z.object({ p256dh: z.string().min(16).max(200), auth: z.string().min(8).max(100) }) });
export const pushUnsubscribe = z.object({ endpoint: z.string().max(1000) });
/** expand: after a save found nothing, also try the numbers next door and the street (issue 87). */
export const addressSuggest = z.object({ q: z.string().trim().min(3).max(200), expand: z.boolean().optional() });
/** Issue 227: the finer roles, and the branches a member is limited to (none is every branch). */
export const memberRole = z.enum(['owner', 'dispatcher', 'viewer', 'branch_manager', 'billing', 'field_lead']);
export const teamAdd = z.object({ email, role: memberRole, branch_ids: z.array(uuid).max(50).nullish() });
export const teamChange = z.object({ role: memberRole, branch_ids: z.array(uuid).max(50).nullish() });
/** Joining the crew: the driver's mobile for route links by text, and whether they agree to texts. No email (D16). */
export const crewJoin = z.object({ consent: z.boolean(), phone: z.union([e164, z.literal('')]).optional() });
export const proCheckout = z.object({ interval: z.enum(['monthly', 'yearly']) });

/** Issue 226: a subcontractor company. Phone and email are the office's contact for it, never a driver's inbox. */
export const subCompanyInput = z.object({
  name: z.string().trim().min(1).max(200),
  contact_name: z.string().trim().max(200).nullish(),
  phone_e164: z.union([e164, z.literal('')]).nullish(),
  email: z.union([email, z.literal('')]).nullish(),
});
export const subCompanyPatch = subCompanyInput.partial().extend({ archived: z.boolean().optional() });
export const subAssign = z.object({ site_ids: z.array(uuid).min(1).max(1000), sub_company_id: uuid.nullable() });
export const subDriver = z.object({ crew_id: uuid, sub_company_id: uuid.nullable() });
export const subAnswer = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status: z.enum(['acknowledged', 'disputed']), note: z.string().max(2000).nullish(), disputed_line: z.string().max(500).nullish(),
});
/** Issue 227: a branch (yard) and moving lots, routes, crew and salt yards into it. */
export const branchInput = z.object({ name: z.string().trim().min(1).max(120), yard_address: z.string().trim().max(300).nullish(), timezone: z.string().max(60).nullish() });
export const branchPatch = branchInput.partial().extend({ archived: z.boolean().optional() });
export const branchAssign = z.object({ kind: z.enum(['site', 'route', 'crew', 'yard']), ids: z.array(uuid).min(1).max(1000), branch_id: uuid.nullable() });
