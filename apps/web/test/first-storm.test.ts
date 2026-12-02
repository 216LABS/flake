import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { and, closeDb, contract, eq, inArray, invoice_draft, job, membership, message_log, run_stop, serviceDb, site, sms_consent, sql, storm, storm_run, tenant } from '@flake/db';
import { evaluateSite } from '@flake/core/trigger';
import { officeRecordText } from '@flake/core/agreement';
import { addDays, todayIn } from '@flake/core/time';
import { decryptToken } from '@/lib/tokens';
import { processActions, resolveToken } from '@/lib/driver';
import { notifyOffice, notifyParty, queueNotify } from '@/lib/messaging';
import { createQuote, getQuote, recordAgreement } from '@/lib/quotes';
import { triggerInputs } from '@/lib/weather';
import { generateDrafts } from '@/lib/billing';
import { assembleProof } from '@/lib/proof';
import { closeStorm, markRunShared, publishStorm, stormLive } from '@/lib/storms';
import { lateCheck } from '@/lib/handlers';
import { autoCloseIdleStorms, idleStorms, snoozeStorm } from '@/lib/idle-storms';
import { companyBadges, companyDetail, isCompaniesAdmin, listCompanies, requireCompaniesAdmin, scrubError } from '@/lib/admin-companies';
import { createStorm, ctxOf, drain, makeWorld, req, stopActions, type World } from './helpers';

const saved = process.env.ADMIN_EMAILS;
/** A day the customer agreed: in the past, within the year Flake accepts. */
const DAY = addDays(todayIn('America/New_York'), -10);
afterEach(() => {
  process.env.ADMIN_EMAILS = saved;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await drain();
  await closeDb();
});

const db = () => serviceDb();
const row = async (id: string) => (await db().select().from(tenant).where(eq(tenant.id, id)))[0]!;
const emailOf = async (userId: string) => ((await db().execute(sql`select email from auth.users where id = ${userId}`)) as unknown as { email: string }[])[0]!.email;
const logs = (tenantId: string) => db().select().from(message_log).where(eq(message_log.tenant_id, tenantId));

describe('issue 244: office alerts reach the company\'s own team with sending off', () => {
  it('emails the owner, still holds the company-phone text, customer messages and anything to a stranger', async () => {
    const w = await makeWorld({ outboundOff: true, smsApproved: true });
    const other = await makeWorld();
    const strangerStaff = await emailOf(other.userId);
    await db().update(tenant).set({ contact_phone: '+12165550177' }).where(eq(tenant.id, w.tenantId));
    for (const phone of ['+12165550177', '+12165550188']) await db().insert(sms_consent).values({ tenant_id: w.tenantId, phone_e164: phone, party: 'customer', opted_in_at: new Date().toISOString(), opted_in_source: 'test' });
    const t = await row(w.tenantId);
    await notifyOffice(t, { headline: 'Site 2 is past its 6:00 AM deadline.', subject: 'Late: Site 2', link: 'http://localhost:3999/storms/x', key: `late_alert:${randomUUID()}` });
    // A customer of this company whose address is another company's owner: a customer message stays held.
    await notifyParty(t, { email: strangerStaff, phone: '+12165550188' }, { template: 'quote', vars: { link: 'https://example.com/q' }, subject: 'Quote', key: `quote:${randomUUID()}` });
    // And a staff-marked alert to someone who isn't on this team is held like any other email.
    await queueNotify(w.tenantId, { email: strangerStaff, staff: true }, { template: 'owner_alert', vars: { headline: 'x', link: 'y' }, subject: 'x', key: `forged:${randomUUID()}` });
    await drain();
    const rows = await logs(w.tenantId);
    const owner = await emailOf(w.userId);
    expect(rows.filter((m) => m.template === 'owner_alert' && m.channel === 'email' && m.to_addr === owner).map((m) => m.status)).toEqual(['sent']);
    expect(rows.find((m) => m.template === 'owner_alert' && m.channel === 'sms')?.status).toBe('blocked');
    expect(rows.filter((m) => m.template === 'quote').map((m) => m.status).sort()).toEqual(['blocked', 'blocked']);
    expect(rows.filter((m) => m.to_addr === strangerStaff).every((m) => m.status === 'blocked')).toBe(true);
    // The viewer gets no alert at all.
    expect(rows.some((m) => m.to_addr === (`v-${w.viewerId}@flake.test`))).toBe(false);
  });

  it('someone removed from the team between queueing and sending gets nothing', async () => {
    const w = await makeWorld({ outboundOff: true });
    const owner = await emailOf(w.userId);
    await notifyOffice(await row(w.tenantId), { headline: 'Problem at Site 1', link: 'http://localhost:3999/storms/x', key: `problem:${randomUUID()}` });
    await db().update(membership).set({ role: 'viewer' }).where(and(eq(membership.tenant_id, w.tenantId), eq(membership.user_id, w.userId)));
    await drain();
    expect((await logs(w.tenantId)).filter((m) => m.to_addr === owner).map((m) => m.status)).toEqual(['blocked']);
  });
});

describe('issue 245: every company at a glance', () => {
  it('is for ADMIN_EMAILS only', () => {
    process.env.ADMIN_EMAILS = 'boss@example.com';
    expect(isCompaniesAdmin('boss@example.com')).toBe(true);
    expect(isCompaniesAdmin('owner@flake.test')).toBe(false);
    expect(isCompaniesAdmin(null)).toBe(false);
  });

  it('a non-admin owner gets a 404 (the gate both pages call first)', () => {
    process.env.ADMIN_EMAILS = 'boss@example.com';
    expect(() => requireCompaniesAdmin('owner@flake.test')).toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    expect(() => requireCompaniesAdmin('boss@example.com')).not.toThrow();
  });

  it('counts each company and flags what will go wrong at the next storm', async () => {
    const w = await makeWorld({ outboundOff: true });
    // No contract signed anywhere, one lot unmapped, and a storm forgotten for a day with nothing done.
    await db().update(contract).set({ status: 'sent' }).where(eq(contract.tenant_id, w.tenantId));
    await db().update(site).set({ nws_office: 'CLE', nws_grid_x: 1, nws_grid_y: 1 }).where(and(eq(site.tenant_id, w.tenantId), inArray(site.id, w.siteIds.slice(0, 5))));
    const out = await createStorm(ctxOf(w), { name: 'Forgotten', routeIds: [w.routeId], crewAssignments: {} });
    await db().update(storm).set({ started_at: new Date(Date.now() - 30 * 3600_000).toISOString() }).where(eq(storm.id, out.storm.id));
    const r = (await listCompanies()).find((x) => x.id === w.tenantId)!;
    expect(r).toMatchObject({ customers: 6, lots: 6, lots_with_forecast: 5, signed: 0, unsigned: 5, drivers: 2, routes: 2, phones_with_alerts: 0, outbound_enabled: false });
    expect(r.owner).toBe(await emailOf(w.userId));
    expect(r.storms_running).toEqual([expect.objectContaining({ name: 'Forgotten', visits: 0 })]);
    expect(companyBadges(r, Date.now(), true).map((b) => b.key).sort()).toEqual(['no_alerts', 'no_forecast', 'no_trigger', 'stale_storm']);
    expect(companyBadges(r, Date.now(), true).find((b) => b.key === 'no_alerts')!.text).toBe('No phone alerts');
    expect(companyBadges(r, Date.now(), false).find((b) => b.key === 'no_alerts')!.text).toBe("Can't get alerts");
  });

  it('the detail shows no message bodies, links or addresses other than the owner\'s', async () => {
    const w = await makeWorld();
    const t = await row(w.tenantId);
    await notifyParty(t, { email: 'kim@example.com' }, { template: 'quote', vars: { link: 'https://flake.example/q/SECRET' }, subject: 'Quote', key: `q:${randomUUID()}` });
    await db().insert(job).values({ kind: 'notify.party', payload: { tenantId: w.tenantId }, attempts: 3, last_error: 'Resend 422: kim@example.com at https://flake.example/q/SECRET rejected, call +1 216 555 0188', dead_at: new Date().toISOString() });
    const d = (await companyDetail(w.tenantId))!;
    const text = JSON.stringify(d);
    expect(text).not.toContain('kim@example.com');
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('555 0188');
    expect(d.jobs[0]!.last_error).toBe('Resend 422: [address] at [link] rejected, call [number]');
    expect(scrubError(null)).toBe('');
    expect(d.messages[0]).toMatchObject({ template: 'quote', to_owner: null });
  });
});

describe('issue 246: an agreement made on paper or by phone', () => {
  const recordFor = async (w: World, siteId: string) => {
    const q = await createQuote(ctxOf(w), { site_id: siteId, season: '2026-27', services: [{ service: 'plow', trigger_in: 2, pricing: { type: 'per_push', amount_cents: 6500 } }], send: false } as never);
    const out = await recordAgreement({ ...ctxOf(w), email: 'owner@flake.test' }, q.contract.id, { name: 'Pat Lee', date: todayIn('America/New_York'), method: 'paper', confirm: true }, { bytes: Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]), type: 'application/pdf' });
    return { q, out };
  };

  it('signs the lot as the office recorded it, so it triggers, bills, and says so in the proof packet, with no message', async () => {
    const w = await makeWorld();
    const lot = w.siteIds[5]!; // Site B: no contract, on Route B.
    const { q, out } = await recordFor(w, lot);
    expect(out.recorded).toBe(1);
    const [k] = await db().select().from(contract).where(eq(contract.id, q.contract.id));
    expect(k).toMatchObject({ status: 'accepted', accepted_name: 'Pat Lee', accepted_ip: null, office_recorded: true, office_method: 'paper', office_recorded_by: w.userId });
    expect(k!.office_upload_path).toMatch(new RegExp(`^${w.tenantId}/signed/.+\\.pdf$`));
    expect(k!.pdf_path).toBeTruthy();

    // Triggers: the lot has a plow trigger now, and a forecast over it is a forecast decision.
    const [s] = await db().select().from(site).where(eq(site.id, lot));
    const input = (await triggerInputs(await row(w.tenantId), [{ id: lot, lat: s!.lat, lon: s!.lon }], Date.now())).get(lot)!;
    expect(input.trigger_in).toBe(2);
    const now = Date.now();
    const hourly = (v: number) => Array.from({ length: 12 }, (_, i) => ({ t: now + i * 3600_000, v }));
    expect(evaluateSite(input, { snowIn: hourly(0.3), iceIn: hourly(0), tempF: hourly(25) }, now, []).map((d) => d.kind)).toContain('forecast');

    // Bills at the quote's price, like an online signature.
    const st = await createStorm(ctxOf(w), { name: 'Paper', routeIds: [w.route2Id], crewAssignments: {} });
    const run = st.runs[0]!;
    const [stop] = await db().select().from(run_stop).where(eq(run_stop.storm_run_id, run.id));
    await processActions(await resolveToken(decryptToken(run.link_token_enc!)), stopActions(stop!.id, new Date(), { minutes: 30 }).actions as never);
    await closeStorm(ctxOf(w), st.storm.id, false);
    await generateDrafts(ctxOf(w), st.storm.id);
    const [draft] = await db().select().from(invoice_draft).where(eq(invoice_draft.storm_id, st.storm.id));
    expect(draft!.subtotal_cents).toBe(6500);

    // The proof packet says the office recorded it, how, and who.
    const proof = await assembleProof(w.tenantId, lot, new Date(Date.now() - 86400_000).toISOString(), new Date(Date.now() + 86400_000).toISOString());
    expect(proof.contract).toMatchObject({ office_recorded: true, office_method: 'paper', office_recorded_by: await emailOf(w.userId), office_upload: { kind: 'pdf' } });
    expect(proof.contract!.office_upload!.sha256).toMatch(/^[0-9a-f]{64}$/);

    // The customer's own link shows it agreed, and nothing was sent to them.
    expect((await getQuote(decryptToken(q.contract.quote_token_enc!))).contract.status).toBe('accepted');
    expect((await logs(w.tenantId)).filter((m) => m.template === 'quote')).toEqual([]);
  });

  it('words it as recorded by the office, never signed online', () => {
    expect(officeRecordText({ office_method: 'phone', office_recorded_by: 'sam@example.com', accepted_at: '2026-11-30T17:00:00Z', accepted_name: 'Pat Lee' }, 'America/New_York'))
      .toBe('Agreement recorded by the office (phone) on Nov 30, 2026 by sam@example.com. Agreed by Pat Lee.');
  });

  it('withdraws any other quote waiting for that lot and season, refuses a future date and a signed contract', async () => {
    const w = await makeWorld();
    const lot = w.siteIds[5]!;
    const ctx = { ...ctxOf(w), email: 'owner@flake.test' };
    const q = await createQuote(ctxOf(w), { site_id: lot, season: '2026-27', services: [{ service: 'plow', trigger_in: 2, pricing: { type: 'per_push', amount_cents: 6500 } }], send: false } as never);
    // An older quote for the same lot and season, left waiting by hand.
    const [old] = await db().insert(contract).values({ tenant_id: w.tenantId, site_id: lot, season: '2026-27', status: 'sent', services: [] }).returning();
    await expect(recordAgreement(ctx, q.contract.id, { name: 'Pat', date: '2099-01-01', method: 'phone', confirm: true }, null)).rejects.toMatchObject({ status: 422 });
    await recordAgreement(ctx, q.contract.id, { name: 'Pat', date: DAY, method: 'phone', confirm: true }, null);
    expect((await db().select().from(contract).where(eq(contract.id, old!.id)))[0]!.status).toBe('void');
    await expect(recordAgreement(ctx, q.contract.id, { name: 'Pat', date: DAY, method: 'phone', confirm: true }, null)).rejects.toMatchObject({ status: 409 });
    // A photo that isn't one is refused by its bytes.
    const q2 = await createQuote(ctxOf(w), { site_id: w.siteIds[0]!, season: '2027-28', services: [{ service: 'plow', trigger_in: 2, pricing: { type: 'per_push', amount_cents: 6500 } }], send: false } as never);
    await expect(recordAgreement(ctx, q2.contract.id, { name: 'Pat', date: DAY, method: 'paper', confirm: true }, { bytes: new TextEncoder().encode('<svg/>'), type: 'image/png' })).rejects.toMatchObject({ status: 422 });
  });

  it('is for owners: a dispatcher or viewer gets a 403, and another company\'s contract is not found', async () => {
    const w = await makeWorld();
    const q = await createQuote(ctxOf(w), { site_id: w.siteIds[5]!, season: '2026-27', services: [{ service: 'plow', trigger_in: 2, pricing: { type: 'per_push', amount_cents: 6500 } }], send: false } as never);
    const auth = await import('@/lib/auth');
    const { HttpError } = await import('@/lib/http');
    vi.spyOn(auth, 'requireApi').mockImplementation(async (min) => {
      if (min === 'owner') throw new HttpError(403, 'Your role cannot do this');
      return { userId: w.userId, tenantId: w.tenantId, role: 'dispatcher', memberRole: 'dispatcher' } as never;
    });
    const { POST } = await import('@/app/api/contracts/[id]/record/route');
    const form = new FormData();
    for (const [k, v] of Object.entries({ name: 'Pat', date: DAY, method: 'paper', confirm: 'true' })) form.set(k, v);
    expect((await POST(req(`/api/contracts/${q.contract.id}/record`, { method: 'POST', body: form }), { params: Promise.resolve({ id: q.contract.id }) })).status).toBe(403);
    expect((await db().select().from(contract).where(eq(contract.id, q.contract.id)))[0]!.status).toBe('draft');
    const stranger = await makeWorld();
    await expect(recordAgreement({ ...ctxOf(stranger), email: null }, q.contract.id, { name: 'Pat', date: DAY, method: 'paper', confirm: true }, null)).rejects.toMatchObject({ status: 404 });
  });
});

describe('issue 248: a route link shared by hand', () => {
  it('records who shared it and when, sends nothing, and the board says "Shared, not opened"', async () => {
    const w = await makeWorld();
    const out = await createStorm(ctxOf(w), { name: 'By hand', routeIds: [w.routeId], crewAssignments: {} });
    const run = out.runs[0]!;
    await markRunShared(ctxOf(w), run.id);
    const [r] = await db().select().from(storm_run).where(eq(storm_run.id, run.id));
    expect(r).toMatchObject({ published_at: null, shared_by_hand_by: w.userId });
    expect(r!.shared_by_hand_at).toBeTruthy();
    expect(await db().select().from(job).where(sql`${job.kind} = 'storm.publish_links' and ${job.payload}->>'runId' = ${run.id}`)).toEqual([]);
    expect((await logs(w.tenantId)).filter((m) => m.template === 'crew_link')).toEqual([]);
    const live = await stormLive({ ...ctxOf(w), timezone: 'America/New_York', role: 'owner' }, out.storm.id);
    const board = live.runs.find((x) => x.id === run.id)!;
    expect(board).toMatchObject({ driver_status: 'shared_not_opened', published_at: null });
    expect(board.crew!.phone).toBe('+12165550191');
    // A viewer never sees a driver's number.
    expect((await stormLive({ userId: w.viewerId, tenantId: w.tenantId, timezone: 'America/New_York', role: 'viewer' }, out.storm.id)).runs[0]!.crew!.phone).toBeNull();
  });
});

describe('issue 249: storms left running with nothing done', () => {
  const ageStorm = (id: string, hours: number) => db().update(storm).set({ started_at: new Date(Date.now() - hours * 3600_000).toISOString() }).where(eq(storm.id, id));

  it('asks at 12 h and not before, never once a visit is in, and Keep it open quiets it for a day', async () => {
    const w = await makeWorld();
    const out = await createStorm(ctxOf(w), { name: 'Test storm', routeIds: [w.routeId], crewAssignments: {} });
    const mine = async () => (await idleStorms({ tenantId: w.tenantId, hours: 12 })).map((s) => s.id);
    await ageStorm(out.storm.id, 11);
    expect(await mine()).toEqual([]);
    await ageStorm(out.storm.id, 13);
    expect(await mine()).toEqual([out.storm.id]);
    expect((await stormLive({ ...ctxOf(w), timezone: 'America/New_York', role: 'owner' }, out.storm.id)).idle).toBe(true);
    await snoozeStorm(ctxOf(w), out.storm.id);
    expect(await mine()).toEqual([]);
    expect((await idleStorms({ tenantId: w.tenantId, hours: 0, snoozed: true })).map((s) => s.id)).toEqual([out.storm.id]);
    // A visit: never again.
    await db().update(storm).set({ nudge_snoozed_until: null }).where(eq(storm.id, out.storm.id));
    const [stop] = await db().select().from(run_stop).where(eq(run_stop.storm_run_id, out.runs[0]!.id));
    await processActions(await resolveToken(decryptToken(out.runs[0]!.link_token_enc!)), stopActions(stop!.id, new Date()).actions as never);
    expect(await mine()).toEqual([]);
  });

  it('closes at 48 h with no drafts and no customer message, and tells the office once', async () => {
    const w = await makeWorld();
    const out = await createStorm(ctxOf(w), { name: 'Forgot it', routeIds: [w.routeId], crewAssignments: {} });
    await ageStorm(out.storm.id, 47);
    await autoCloseIdleStorms();
    expect((await db().select().from(storm).where(eq(storm.id, out.storm.id)))[0]!.status).toBe('active');
    await ageStorm(out.storm.id, 49);
    await autoCloseIdleStorms();
    await autoCloseIdleStorms();
    const [s] = await db().select().from(storm).where(eq(storm.id, out.storm.id));
    expect(s).toMatchObject({ status: 'closed', closed_note: 'Closed by Flake: no visits in 48 h' });
    await drain();
    expect(await db().select().from(invoice_draft).where(eq(invoice_draft.storm_id, out.storm.id))).toEqual([]);
    const rows = await logs(w.tenantId);
    expect(rows.filter((m) => m.template === 'owner_alert' && m.channel === 'email').map((m) => m.to_addr)).toEqual([await emailOf(w.userId)]);
    expect(rows.filter((m) => m.template !== 'owner_alert' && m.template !== 'push')).toEqual([]);
  });

  it('a late lot alerts only when the driver has the route: opened, shared by hand, or a text that went', async () => {
    const w = await makeWorld();
    const out = await createStorm(ctxOf(w), { name: 'Late', routeIds: [w.routeId], crewAssignments: {} });
    // Every lot opens by midnight and the storm started yesterday, so they are late whatever the hour. (Site 2's seeded
    // 6:00 AM made this fail whenever the suite ran between midnight and 6 AM Eastern.)
    await serviceDb().execute(sql`update site set service_window = '{"open_by":"00:00"}'::jsonb where tenant_id = ${w.tenantId}`);
    await ageStorm(out.storm.id, 26);
    await publishStorm(ctxOf(w), out.storm.id); // Texting isn't set up: nothing is sent.
    await drain();
    const late = async () => (await logs(w.tenantId)).filter((m) => m.template === 'owner_alert' && (m.related as { storm_id?: string } | null)?.storm_id === out.storm.id);
    await lateCheck();
    await drain();
    expect(await late()).toEqual([]);
    await markRunShared(ctxOf(w), out.runs[0]!.id);
    await lateCheck();
    await drain();
    expect((await late()).length).toBeGreaterThan(0);
  });

  it('Start storm can close the forgotten one first, leaving exactly one active storm', async () => {
    const w = await makeWorld();
    const old = await createStorm(ctxOf(w), { name: 'Old test', routeIds: [w.routeId], crewAssignments: {} });
    const offered = await idleStorms({ tenantId: w.tenantId, hours: 0, snoozed: true });
    expect(offered.map((s) => s.id)).toEqual([old.storm.id]);
    for (const s of offered) await closeStorm(ctxOf(w), s.id, false);
    const { createStorm: start } = await import('@/lib/storms');
    await start(ctxOf(w), { name: 'Real snow', routeIds: [w.routeId], crewAssignments: {} });
    expect((await db().select().from(storm).where(and(eq(storm.tenant_id, w.tenantId), eq(storm.status, 'active')))).map((s) => s.name)).toEqual(['Real snow']);
  });
});
