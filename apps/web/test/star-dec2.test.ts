import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, closeDb, eq, serviceDb, site, sql, trigger_alert } from '@flake/db';
import type { SiteDecision } from '@flake/core/trigger';
import { setSetting } from '@/lib/providers';
import { evaluateTenant, fetchCell, mapSites } from '@/lib/weather';
import { makeWorld, type World } from './helpers';

afterAll(() => closeDb());

const db = () => serviceDb();
const DAY = 24 * 60 * 60 * 1000;
const forecastAlerts = (tenantId: string) => db().select().from(trigger_alert).where(and(eq(trigger_alert.tenant_id, tenantId), eq(trigger_alert.kind, 'forecast')));

/**
 * STAR, Dec 2: a driver's depth tap folded new lots into a 12-day-old open alert, and the owner heard "26 sites at
 * trigger", mostly retired lots. An open alert now grows only in its first day, and retired lots leave its count.
 */
describe('open alerts: only a fresh one grows, retired lots drop out', () => {
  let w: World;
  let alertId: string;
  let lots: string[];

  /** Take one lot back out of the alert and push its last look past the debounce, so the next evaluation re-adds it. */
  async function forget(siteId: string, createdAt?: string, evaluatedAt = '2025-12-12T10:00:00Z', grownAt?: string) {
    const [a] = await db().select().from(trigger_alert).where(eq(trigger_alert.id, alertId));
    const sites = ((a!.detail.sites ?? []) as SiteDecision[]).filter((d) => d.site_id !== siteId);
    await db().update(trigger_alert).set({
      site_ids: a!.site_ids.filter((id) => id !== siteId),
      detail: { ...a!.detail, sites, evaluated_at: evaluatedAt, ...(grownAt ? { grown_at: grownAt } : {}) },
      ...(createdAt ? { created_at: createdAt } : {}),
    }).where(eq(trigger_alert.id, alertId));
  }

  beforeAll(async () => {
    w = await makeWorld();
    await setSetting('dev.weather_fixture', 'lakewood-lake-effect-2025-12');
    await setSetting('dev.clock', '2025-12-12T20:00:00Z');
    await mapSites(w.tenantId);
    await db().execute(sql`alter table weather_snapshot disable trigger weather_snapshot_append_only`);
    await db().execute(sql`delete from weather_snapshot where request_url like 'mock://%' and source = 'nws_grid'`);
    await db().execute(sql`alter table weather_snapshot enable trigger weather_snapshot_append_only`);
    const cells = await db().execute(sql`select distinct nws_office as office, nws_grid_x as x, nws_grid_y as y from site where tenant_id = ${w.tenantId} and nws_office is not null`) as unknown as { office: string; x: number; y: number }[];
    for (const c of cells) await fetchCell(c.office, c.x, c.y);
    await evaluateTenant(w.tenantId);
    const rows = await forecastAlerts(w.tenantId);
    expect(rows).toHaveLength(1);
    alertId = rows[0]!.id;
    lots = rows[0]!.site_ids;
    expect(lots.length, 'the fixture puts at least three lots at trigger').toBeGreaterThanOrEqual(3);
  });

  it('a lot reaching trigger joins the alert raised today, and a retired lot leaves it and its count', async () => {
    const [joining, retired] = [lots[0]!, lots[1]!];
    await forget(joining);
    await db().update(site).set({ active: false }).where(eq(site.id, retired));
    await evaluateTenant(w.tenantId);
    const rows = await forecastAlerts(w.tenantId);
    expect(rows).toHaveLength(1);
    const a = rows[0]!;
    expect(a.status).toBe('open');
    expect(a.site_ids).toContain(joining);
    expect(a.site_ids).not.toContain(retired);
    expect(((a.detail.sites ?? []) as SiteDecision[]).some((d) => d.site_id === retired)).toBe(false);
    const n = a.site_ids.length;
    expect(a.detail.headline).toContain(`${n} site${n === 1 ? '' : 's'} at trigger`);
  });

  it('an alert raised 3 days ago that grew an hour ago is still growing: one storm, one alert', async () => {
    const joining = lots[0]!;
    await forget(joining, new Date(Date.now() - 3 * DAY).toISOString(), '2025-12-12T10:00:00Z', new Date(Date.now() - 60 * 60 * 1000).toISOString());
    await evaluateTenant(w.tenantId);
    const rows = await forecastAlerts(w.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.site_ids).toContain(joining);
  });

  it('an alert raised 12 days ago is replaced at once, not held back 30 minutes behind it', async () => {
    const joining = lots[2]!;
    // Its last look was 5 minutes ago on the weather clock, inside the old 30-minute hold.
    await forget(joining, new Date(Date.now() - 12 * DAY).toISOString(), '2025-12-12T19:55:00Z', new Date(Date.now() - 12 * DAY).toISOString());
    await evaluateTenant(w.tenantId);
    const rows = await forecastAlerts(w.tenantId);
    const old = rows.find((r) => r.id === alertId)!;
    expect(old.status).toBe('dismissed');
    const fresh0 = rows.find((r) => r.status === 'open')!;
    expect(old.detail.replaced_by, 'marked replaced, not dismissed by a person').toBe(fresh0.id);
    expect(old.site_ids).not.toContain(joining);
    const fresh = rows.filter((r) => r.status === 'open');
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.site_ids).toEqual([joining]);
    expect(fresh[0]!.detail.headline).toContain('1 site at trigger');
  });
});

/** Sam, Dec 2: an open alert nobody acted on closes itself after 72 h without growing, on the 5-minute late check. */
describe('stale open alerts expire', () => {
  it('expires an alert after 3 days, marked expired, and leaves a 71-hour-old one open', async () => {
    const { expireStaleAlerts } = await import('@/lib/weather');
    const w = await makeWorld();
    const [old] = await db().insert(trigger_alert).values({ tenant_id: w.tenantId, kind: 'forecast', site_ids: [w.siteIds[0]!], detail: { headline: 'Old' }, created_at: new Date(Date.now() - 3 * DAY).toISOString() }).returning();
    const [fresh] = await db().insert(trigger_alert).values({ tenant_id: w.tenantId, kind: 'forecast', site_ids: [w.siteIds[1]!], detail: { headline: 'New' }, created_at: new Date(Date.now() - 71 * 60 * 60 * 1000).toISOString() }).returning();
    // One that grew an hour ago is still live, however old.
    const [grown] = await db().insert(trigger_alert).values({ tenant_id: w.tenantId, kind: 'depth_report', site_ids: [w.siteIds[2]!], detail: { headline: 'Grew', grown_at: new Date(Date.now() - 60 * 60 * 1000).toISOString() }, created_at: new Date(Date.now() - 5 * DAY).toISOString() }).returning();
    expect(await expireStaleAlerts()).toBeGreaterThanOrEqual(1);
    const rows = new Map((await db().select().from(trigger_alert).where(eq(trigger_alert.tenant_id, w.tenantId))).map((r) => [r.id, r]));
    expect(rows.get(old!.id)!.status).toBe('dismissed');
    expect(rows.get(old!.id)!.detail.expired_at).toBeTruthy();
    expect(rows.get(fresh!.id)!.status).toBe('open');
    expect(rows.get(grown!.id)!.status).toBe('open');
  });
});

/** Issue 273: lots added after the map job started still get a job of their own. */
describe('new lots always get a map job', () => {
  it('one waiting job covers many lots; once it starts, the next lot queues another', async () => {
    const { queueMapNewLots } = await import('@/lib/sites');
    const w = await makeWorld();
    const jobs = async () => (await db().execute(sql`select id from job where kind = 'weather.map_sites' and payload->>'tenantId' = ${w.tenantId} and done_at is null`) as unknown as { id: number }[]);
    await queueMapNewLots(w.tenantId);
    await queueMapNewLots(w.tenantId);
    expect(await jobs()).toHaveLength(1);
    // The worker takes it.
    await db().execute(sql`update job set locked_until = now() + interval '1 minute' where kind = 'weather.map_sites' and payload->>'tenantId' = ${w.tenantId}`);
    await queueMapNewLots(w.tenantId);
    expect(await jobs()).toHaveLength(2);
    await db().execute(sql`delete from job where kind = 'weather.map_sites' and payload->>'tenantId' = ${w.tenantId}`);
  });
});
