import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, eq, withUser, invoice_draft, run_stop, serviceDb, site, sql, storm_run } from '@flake/db';
import { decryptToken } from '@/lib/tokens';
import { processActions, resolveToken } from '@/lib/driver';
import { closeStorm, publishStorm } from '@/lib/storms';
import { generateDrafts } from '@/lib/billing';
import {
  adminBills, adminCustomers, adminDrivers, adminLots, adminMessages, adminRoutes, adminStorms, adminVisits, asTab, cityZip, companyHead, logAdminView, tabCounts,
} from '@/lib/admin-companies';
import { createStorm, ctxOf, makeWorld, stopActions } from './helpers';

/** Issue 250: the platform admin's read-only tabs for one company. */
afterAll(() => closeDb());
const db = () => serviceDb();
const count = async (q: ReturnType<typeof sql>) => ((await db().execute(q)) as unknown as { n: number }[])[0]!.n;

describe('cityZip', () => {
  it('keeps the city and ZIP and drops the street', () => {
    expect(cityZip('1470 Detroit Ave, Lakewood, OH 44107')).toBe('Lakewood 44107');
    expect(cityZip('1470 Detroit Ave, Lakewood, OH')).toBe('Lakewood');
    expect(cityZip('12 Elm St, Suite 4, Rocky River, OH 44116-1234, USA')).toBe('Rocky River 44116');
    expect(cityZip('100 Lake Ave Lakewood OH 44107')).toBe('44107');
    expect(cityZip('100 Lake Ave Lakewood OH')).toBe('');
    expect(cityZip(null)).toBe('');
  });

  it('an unknown tab opens the overview', () => {
    expect(asTab('drivers')).toBe('drivers');
    expect(asTab('nope')).toBe('overview');
    expect(asTab(undefined)).toBe('overview');
  });
});

describe('a company seen through the admin tabs', () => {
  it('counts match SQL; addresses, contacts, prices, bill lines and message text show; no key link, pay link or photo path does', async () => {
    const w = await makeWorld();
    await db().update(site).set({ address: '1470 Detroit Ave, Lakewood, OH 44107' }).where(eq(site.id, w.siteIds[0]!));
    // A storm with a sent route, one visit with a photo, then a bill with a pay link.
    const st = await createStorm(ctxOf(w), { name: 'Admin drill', routeIds: [w.routeId], crewAssignments: {} });
    await publishStorm(ctxOf(w), st.storm.id);
    const run = st.runs[0]!;
    const token = decryptToken(run.link_token_enc!);
    const [stop] = await db().select().from(run_stop).where(eq(run_stop.storm_run_id, run.id));
    await processActions(await resolveToken(token), stopActions(stop!.id, new Date()).actions as never);
    const [v] = (await db().execute(sql`select id from visit where storm_id = ${st.storm.id} limit 1`)) as unknown as { id: string }[];
    await db().execute(sql`insert into visit_photo (tenant_id, visit_id, client_uuid, phase, storage_path, sha256) values (${w.tenantId}, ${v!.id}, gen_random_uuid(), 'after', 'secret-bucket/visit/photo-abc.jpg', 'abc')`);
    await closeStorm(ctxOf(w), st.storm.id, true);
    await generateDrafts(ctxOf(w), st.storm.id);
    await db().update(invoice_draft).set({ pay_link: 'https://pay.example/inv_secret_123' }).where(eq(invoice_draft.storm_id, st.storm.id));
    // A message whose body carries the driver's route link, the way a route text does.
    await db().execute(sql`insert into message_log (tenant_id, channel, to_addr, template, body, status, idempotency_key) values (${w.tenantId}, 'sms', '+12165550191', 'crew_link', ${`Your route: http://localhost:3999/d/${token} reply STOP to opt out`}, 'sent', ${`admin-test:${w.tenantId}`})`);

    const head = await companyHead(w.tenantId);
    const counts = await tabCounts(w.tenantId);
    const t = w.tenantId;
    expect(counts).toEqual({
      customers: await count(sql`select count(*)::int as n from customer where tenant_id = ${t}`),
      lots: await count(sql`select count(*)::int as n from site where tenant_id = ${t}`),
      drivers: await count(sql`select count(*)::int as n from crew_member where tenant_id = ${t}`),
      routes: await count(sql`select count(*)::int as n from route where tenant_id = ${t}`),
      storms: 1,
      visits: 1,
      bills: await count(sql`select count(*)::int as n from invoice_draft where tenant_id = ${t}`),
      messages: await count(sql`select count(*)::int as n from message_log where tenant_id = ${t}`),
    });
    expect(counts.bills).toBeGreaterThan(0);

    const tabs = {
      customers: await adminCustomers(t), lots: await adminLots(t), drivers: await adminDrivers(t), routes: await adminRoutes(t),
      storms: await adminStorms(t), visits: await adminVisits(t), bills: await adminBills(t), messages: await adminMessages(t, head!.owner),
    };
    // Every list holds every row (this company is under each cap).
    for (const k of ['customers', 'lots', 'drivers', 'routes', 'storms', 'visits', 'bills'] as const) expect(tabs[k], k).toHaveLength(counts[k]);

    const all = JSON.stringify(tabs);
    // What 216LABS needs to triage is all there (Sam, Nov 30): every street, phone and email.
    const streets = ((await db().execute(sql`select address from site where tenant_id = ${t}`)) as unknown as { address: string }[]).map((s) => s.address.split(',')[0]!);
    const contacts = ((await db().execute(sql`select phone_e164 as a, email as b from crew_member where tenant_id = ${t} union all select phone_e164, email from customer where tenant_id = ${t}`)) as unknown as { a: string | null; b: string | null }[])
      .flatMap((r) => [r.a, r.b]).filter((x): x is string => Boolean(x));
    for (const shown of [...streets, ...contacts]) expect(all, shown).toContain(shown);
    // Never a link that works as a key, a pay link, or a photo's storage path.
    const runs = await db().select().from(storm_run).where(eq(storm_run.tenant_id, t));
    for (const secret of [token, ...runs.map((r) => r.link_token_hash), 'inv_secret_123', 'pay.example', 'secret-bucket', 'photo-abc']) {
      expect(all, secret).not.toContain(secret);
    }
    expect(all).not.toMatch(/https?:\/\//);
    const routeText = tabs.messages.find((m) => m.template === 'crew_link')!;
    expect(routeText.body).toBe('Your route: [link] reply STOP to opt out');
    expect(routeText.to).toBe('+12165550191');

    // What else the tabs say.
    expect(tabs.lots.map((l) => l.name)).toContain('Site 0, 1470 Detroit Ave, Lakewood, OH 44107'.replace('Site 0', (await db().select().from(site).where(eq(site.id, w.siteIds[0]!)))[0]!.label));
    expect(tabs.customers.some((c) => c.contracts.some((k) => k.services.some((s) => /\$\d/.test(s))))).toBe(true);
    expect(tabs.bills.some((b) => b.lines.length > 0 && b.lines.every((l) => l.description.length > 0))).toBe(true);
    expect(tabs.visits[0]!.photo_ids).toHaveLength(1);
    expect(tabs.storms[0]!.visits).toHaveLength(1);
    expect(tabs.storms[0]!.visits[0]!.photos).toBe(1);
    expect(tabs.visits[0]!.photos).toBe(1);
    const subtotals = ((await db().execute(sql`select id, coalesce(subtotal_cents, 0)::int as c from invoice_draft where tenant_id = ${t}`)) as unknown as { id: string; c: number }[]);
    expect(tabs.bills.map((b) => [b.id, b.amount_cents]).sort()).toEqual(subtotals.map((s) => [s.id, s.c]).sort());
    expect(tabs.routes.find((r) => r.id === w.routeId)!.stops.length).toBeGreaterThan(0);
  });

  it("a driver's link reads not sent, sent but never opened, then opened", async () => {
    const w = await makeWorld();
    const st = await createStorm(ctxOf(w), { name: 'Links', routeIds: [w.routeId], crewAssignments: {} });
    const run = st.runs[0]!;
    const state = async () => (await adminDrivers(w.tenantId)).find((d) => d.id === run.crew_id)!;
    expect((await adminDrivers(w.tenantId)).find((d) => d.id === w.crew2Id)!.link).toBe('none');
    expect((await state()).link).toBe('not_sent');
    await db().update(storm_run).set({ shared_by_hand_at: new Date().toISOString() }).where(eq(storm_run.id, run.id));
    expect((await state()).link).toBe('sent');
    expect((await state()).last_seen).toBeNull();
    const opened = new Date().toISOString();
    await db().update(storm_run).set({ link_opened_at: opened }).where(eq(storm_run.id, run.id));
    expect((await state()).link).toBe('opened');
    expect(Date.parse((await state()).last_seen!)).toBe(Date.parse(opened));
  });

  it('logs who opened which tab of which company, and nothing else', async () => {
    const w = await makeWorld();
    await logAdminView('Boss@Example.com', w.tenantId, 'drivers');
    const rows = (await db().execute(sql`select * from admin_view_log where tenant_id = ${w.tenantId}`)) as unknown as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ admin_email: 'boss@example.com', tab: 'drivers' });
    expect(Object.keys(rows[0]!).sort()).toEqual(['admin_email', 'id', 'tab', 'tenant_id', 'viewed_at']);
  });

  it("the office can't read the log, even its own company's rows", async () => {
    const w = await makeWorld();
    await logAdminView('boss@example.com', w.tenantId, 'overview');
    const err = await withUser(w.userId, (tx) => tx.execute(sql`select * from admin_view_log`)).then(() => null, (e: Error & { cause?: Error }) => e.cause?.message ?? e.message);
    expect(err).toMatch(/permission denied/);
  });
});
