import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, closeDb, contract, eq, inArray, message_log, push_subscription, serviceDb, site, sql, storm, tenant, trigger_alert } from '@flake/db';
import { setSetting } from '@/lib/providers';
import { mapSites, scheduleWeather } from '@/lib/weather';
import { createStorm, ctxOf, drain, makeWorld, type World } from './helpers';

/**
 * The weather fire drill (issue 247). The forecast and NWS-alert triggers had never fired in production, so this runs
 * the whole chain the way the scheduler does, on the mock NWS fixtures:
 *
 *   scheduleWeather -> weather.fetch_cell / weather.fetch_alerts jobs -> parse (mm to inches) -> trigger.evaluate
 *   -> trigger_alert -> notify.push + owner_alert email -> Start storm from the alert
 *
 * It runs with `pnpm drill:weather`, and inside `pnpm verify` on every push. Never against production: it sets the
 * dev.* weather clock and fixture, which production ignores.
 */
afterAll(() => closeDb());

const db = () => serviceDb();
const PLOW = (trigger_in: number) => ({ service: 'plow', trigger_in, pricing: { type: 'per_push', amount_cents: 6500 } });
const SALT = { service: 'salt', pricing: { type: 'per_application', amount_cents: 4000 } };

/** Three Lakewood lots: a 2" plow lot, a zero-tolerance plow lot, and a salt-only lot. The rest of the world retired. */
async function drillCompany(opts: { sendingOff?: boolean } = {}) {
  const w = await makeWorld({ outboundOff: opts.sendingOff });
  await db().update(tenant).set({ name: opts.sendingOff ? 'Drill Plow (sending off)' : 'Drill Plow' }).where(eq(tenant.id, w.tenantId));
  const [plow2, zero, salt, ...rest] = w.siteIds;
  for (const [id, services] of [[plow2!, [PLOW(2)]], [zero!, [PLOW(0)]], [salt!, [SALT]]] as const) {
    await db().update(contract).set({ services: services as never }).where(eq(contract.site_id, id));
  }
  await db().update(site).set({ active: false }).where(inArray(site.id, rest));
  // The owner's phone has alerts on (the mock push provider records instead of sending).
  await db().insert(push_subscription).values({ tenant_id: w.tenantId, user_id: w.userId, endpoint: `https://push.example/drill/${w.tenantId}`, p256dh: 'drill', auth: 'drill' });
  await mapSites(w.tenantId);
  return { w, plow2: plow2!, zero: zero!, salt: salt! };
}

const alertsOf = (tenantId: string) => db().select().from(trigger_alert).where(eq(trigger_alert.tenant_id, tenantId));
const messagesOf = async (tenantId: string, template: string) => db().select().from(message_log).where(and(eq(message_log.tenant_id, tenantId), eq(message_log.template, template)));
const ownerEmail = async (w: World) => ((await db().execute(sql`select email from auth.users where id = ${w.userId}`)) as unknown as { email: string }[])[0]!.email;

/**
 * One scheduler tick, the way pg_cron calls it, then every job it queued, and the jobs those queued. Weather jobs are
 * deduped per real 15-minute window; the drill moves its clock hours in seconds, so finished ones are cleared first,
 * as the next window would.
 */
async function tick(clock: string) {
  await db().execute(sql`delete from job where kind like 'weather.%' and done_at is not null`);
  await setSetting('dev.clock', clock);
  await scheduleWeather();
  await drain();
}

/**
 * Forget mock snapshots, so the drill's conditional fetches see a fresh forecast, and so the model runs the drill's
 * ticks stored (covering only the lots active then) don't stand in for later tests' runs.
 */
async function freshCells() {
  await db().execute(sql`alter table weather_snapshot disable trigger weather_snapshot_append_only`);
  await db().execute(sql`delete from weather_snapshot where request_url like 'mock://%' and source in ('nws_grid', 'nws_alerts', 'nbm', 'nowcast', 'mrms')`);
  await db().execute(sql`alter table weather_snapshot enable trigger weather_snapshot_append_only`);
}

describe('weather fire drill (issue 247)', () => {
  let on: Awaited<ReturnType<typeof drillCompany>>;
  let off: Awaited<ReturnType<typeof drillCompany>>;

  beforeAll(async () => {
    await setSetting('dev.weather_fixture', 'lakewood-lake-effect-2025-12');
    await freshCells();
    on = await drillCompany();
    off = await drillCompany({ sendingOff: true });
    // The lake-effect warning starts at 18:00 UTC; six hours before.
    await tick('2025-12-12T12:00:00Z');
  });

  afterAll(async () => {
    await freshCells();
    await db().execute(sql`delete from job where kind like 'weather.%' and done_at is not null`);
    await setSetting('dev.clock', '2025-12-12T20:00:00Z');
    await setSetting('dev.weather_fixture', 'lakewood-lake-effect-2025-12');
  });

  it('six hours out, 0.5" is coming: the zero tolerance lot alerts, the 2" lot and the salt-only lot do not yet', async () => {
    for (const c of [on, off]) {
      const forecast = (await alertsOf(c.w.tenantId)).filter((a) => a.kind === 'forecast');
      expect(forecast, 'one forecast alert').toHaveLength(1);
      expect(forecast[0]!.site_ids).toEqual([c.zero]);
      // Inches, not millimetres: the fixture's 12.7 mm reads as 0.5", never 12.7".
      expect(forecast[0]!.detail.headline).toMatch(/^Lakewood: 0\.5" forecast/);
      expect(forecast[0]!.snapshot_ids.length).toBeGreaterThan(0);
      // No warning is out yet.
      expect((await alertsOf(c.w.tenantId)).filter((a) => a.kind === 'nws_alert')).toEqual([]);
    }
  });

  it('each alert reaches the owner once by phone and once by email, sending on or off (issue 244)', async () => {
    for (const c of [on, off]) {
      const alerts = await alertsOf(c.w.tenantId);
      const push = await messagesOf(c.w.tenantId, 'push');
      const email = (await messagesOf(c.w.tenantId, 'owner_alert')).filter((m) => m.channel === 'email');
      expect(push.filter((m) => m.status === 'sent')).toHaveLength(alerts.length);
      const owner = await ownerEmail(c.w);
      expect(email.map((m) => [m.to_addr, m.status])).toEqual(alerts.map(() => [owner, 'sent']));
    }
  });

  it('running the scheduler again changes nothing: no new alert, no second message', async () => {
    const before = { alerts: (await alertsOf(on.w.tenantId)).length, push: (await messagesOf(on.w.tenantId, 'push')).length, email: (await messagesOf(on.w.tenantId, 'owner_alert')).length };
    await tick('2025-12-12T12:10:00Z');
    expect((await alertsOf(on.w.tenantId)).length).toBe(before.alerts);
    expect((await messagesOf(on.w.tenantId, 'push')).length).toBe(before.push);
    expect((await messagesOf(on.w.tenantId, 'owner_alert')).length).toBe(before.email);
  });

  it('past the onset, the 2" lot joins the same alert instead of a second one, and the owner hears once more', async () => {
    const emails = (await messagesOf(on.w.tenantId, 'owner_alert')).length;
    const alerts = (await alertsOf(on.w.tenantId)).length;
    await tick('2025-12-12T20:00:00Z');
    for (const c of [on, off]) {
      const forecast = (await alertsOf(c.w.tenantId)).filter((a) => a.kind === 'forecast');
      expect(forecast).toHaveLength(1);
      expect([...forecast[0]!.site_ids].sort()).toEqual([c.plow2, c.zero].sort());
      expect(forecast[0]!.site_ids).not.toContain(c.salt);
      const inches = Number(forecast[0]!.detail.headline.match(/(\d+(?:\.\d+)?)"/)![1]);
      expect(inches).toBeGreaterThanOrEqual(2);
      expect(inches).toBeLessThan(10);
    }
    // Also new now: the warning in effect, and snow already down past the zero tolerance lot's trigger. One email for
    // each new alert, and one for the alert that grew.
    const now = await alertsOf(on.w.tenantId);
    expect(now.filter((a) => a.kind === 'nws_alert')).toHaveLength(1);
    expect(now.filter((a) => a.kind === 'depth_report').flatMap((a) => a.site_ids)).toEqual([on.zero]);
    expect((await messagesOf(on.w.tenantId, 'owner_alert')).length).toBe(emails + (now.length - alerts) + 1);
  });

  it('the warning alerts once however often the scheduler runs', async () => {
    await tick('2025-12-12T20:20:00Z');
    for (const c of [on, off]) {
      const nws = (await alertsOf(c.w.tenantId)).filter((a) => a.kind === 'nws_alert');
      expect(nws).toHaveLength(1);
      expect(nws[0]!.detail.headline).toContain('Lake Effect Snow Warning');
    }
  });

  it('Start storm from the alert carries the forecast snapshots into the storm', async () => {
    const [alert] = (await alertsOf(on.w.tenantId)).filter((a) => a.kind === 'forecast');
    const out = await createStorm(ctxOf(on.w), { name: 'Drill storm', routeIds: [on.w.routeId], crewAssignments: {}, triggerAlertId: alert!.id, siteIds: alert!.site_ids });
    expect(out.storm.forecast_snapshot_ids).toEqual(expect.arrayContaining(alert!.snapshot_ids));
    expect((await db().select().from(trigger_alert).where(eq(trigger_alert.id, alert!.id)))[0]!.status).toBe('dispatched');
    await db().update(storm).set({ status: 'closed', closed_at: new Date().toISOString() }).where(eq(storm.id, out.storm.id));
  });

  it('a quiet forecast makes no alert at all', async () => {
    await setSetting('dev.weather_fixture', 'quiet');
    await freshCells();
    const quiet = await drillCompany();
    await tick('2025-12-12T12:00:00Z');
    // The quiet forecast was really fetched and read, and it made nothing.
    expect((await db().execute(sql`select 1 from weather_snapshot where source = 'nws_grid' and request_url like '%fixture=quiet%'`)).length).toBeGreaterThan(0);
    expect(await alertsOf(quiet.w.tenantId)).toEqual([]);
    expect(await messagesOf(quiet.w.tenantId, 'push')).toEqual([]);
  });

  it('a refreeze after a storm calls for salt on the salt lot', async () => {
    await setSetting('dev.weather_fixture', 'refreeze');
    await freshCells();
    const cold = await drillCompany();
    // Snow still on the ground: this company ran a storm in the last three days.
    await db().insert(storm).values({ tenant_id: cold.w.tenantId, name: 'Earlier', started_at: '2025-12-11T12:00:00Z', closed_at: '2025-12-11T20:00:00Z', status: 'closed' });
    await tick('2025-12-12T18:00:00Z');
    const salty = (await alertsOf(cold.w.tenantId)).filter((a) => a.kind === 'refreeze' || a.kind === 'salt_run');
    expect(salty.length).toBeGreaterThan(0);
    expect(salty.flatMap((a) => a.site_ids)).toContain(cold.salt);
    await setSetting('dev.weather_fixture', 'lakewood-lake-effect-2025-12');
  });

  it('only the drill company owner got these emails: nobody outside the company', async () => {
    for (const c of [on, off]) {
      const members = ((await db().execute(sql`select lower(u.email) as email from membership m join auth.users u on u.id = m.user_id where m.tenant_id = ${c.w.tenantId}`)) as unknown as { email: string }[]).map((r) => r.email);
      const to = (await messagesOf(c.w.tenantId, 'owner_alert')).filter((m) => m.channel === 'email').map((m) => m.to_addr.toLowerCase());
      for (const addr of to) expect(members).toContain(addr);
    }
  });
});
