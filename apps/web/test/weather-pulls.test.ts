import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, eq, serviceDb, sql, tenant } from '@flake/db';
import * as providers from '@/lib/providers';
import { backoffKey, fetchCell, fetchModel, mapSites, MODEL_BACKOFF_MS, scheduleWeather } from '@/lib/weather';
import { createStorm, ctxOf, makeWorld } from './helpers';

/** Issue 257: no weather pulls for idle QA and test companies, and NOAA throttling backs off instead of retrying. */
const db = () => serviceDb();
// scheduleWeather queues work for every company in the database; leave none of it for other files to run.
const clearWeatherJobs = () => db().execute(sql`delete from job where kind like 'weather.%' and done_at is null`);
afterEach(() => clearWeatherJobs());
afterAll(async () => {
  await clearWeatherJobs();
  await closeDb();
});

async function company(name: string) {
  const w = await makeWorld();
  await db().update(tenant).set({ name }).where(eq(tenant.id, w.tenantId));
  await mapSites(w.tenantId);
  return w;
}
const alertJobs = async (tenantId: string) => (await db().execute(sql`select id from job where kind = 'weather.fetch_alerts' and payload->>'tenantId' = ${tenantId}`)) as unknown as unknown[];

describe('who weather is pulled for (257)', () => {
  it('an idle QA company gets no pulls, and gets them again once it has a running storm', async () => {
    const qa = await company(`QA idle ${Date.now()}`);
    await scheduleWeather();
    expect(await alertJobs(qa.tenantId)).toHaveLength(0);
    await createStorm(ctxOf(qa), { name: 'QA storm', routeIds: [qa.routeId], crewAssignments: {} });
    await scheduleWeather();
    expect(await alertJobs(qa.tenantId)).toHaveLength(1);
  });

  it('a QA company someone signed in to in the last 48 hours still gets pulls', async () => {
    const qa = await company(`QA in use ${Date.now()}`);
    await db().execute(sql`update auth.users set last_sign_in_at = now() - interval '2 hours' where id = ${qa.userId}`);
    await scheduleWeather();
    expect(await alertJobs(qa.tenantId)).toHaveLength(1);
  });

  it('a real company and the demo company always get pulls', async () => {
    const real = await company(`Kowalski Snow ${Date.now()}`);
    const demo = await company(`Flip's Plowing (Demo) ${Date.now()}`);
    await scheduleWeather();
    expect(await alertJobs(real.tenantId)).toHaveLength(1);
    expect(await alertJobs(demo.tenantId)).toHaveLength(1);
  });
});

describe('NOAA throttling (257)', () => {
  it('a 403 leaves that source alone for the backoff window, then it is tried again', async () => {
    await company(`Backoff Plow ${Date.now()}`);
    const real = await providers.getProviders();
    const fetchNbm = vi.fn(async () => { throw new Error('NOMADS 403 for https://nomads.example/blend.idx'); });
    const spy = vi.spyOn(providers, 'getProviders').mockResolvedValue({ ...real, weather: Object.assign(Object.create(Object.getPrototypeOf(real.weather)), real.weather, { fetchNbm }) });
    try {
      expect(await fetchModel('nbm')).toBeNull();
      expect(fetchNbm).toHaveBeenCalledTimes(1);
      const until = await providers.getSetting<string>(backoffKey('nbm'));
      expect(Date.parse(until!) - Date.now()).toBeGreaterThan(MODEL_BACKOFF_MS - 60_000);
      // Within the window: NOAA isn't asked at all.
      expect(await fetchModel('nbm')).toBeNull();
      expect(fetchNbm).toHaveBeenCalledTimes(1);
      // Window over: asked again.
      await providers.setSetting(backoffKey('nbm'), new Date(Date.now() - 1000).toISOString());
      await fetchModel('nbm');
      expect(fetchNbm).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
      await db().execute(sql`delete from app_setting where key = ${backoffKey('nbm')}`);
    }
  });

  it('a server error is skipped without a backoff', async () => {
    const real = await providers.getProviders();
    const spy = vi.spyOn(providers, 'getProviders').mockResolvedValue({ ...real, weather: Object.assign(Object.create(Object.getPrototypeOf(real.weather)), real.weather, { fetchRadar: async () => { throw new Error('MRMS 502'); } }) });
    try {
      expect(await fetchModel('radar')).toBeNull();
      expect(await providers.getSetting(backoffKey('radar'))).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('NWS "not modified" (STAR on #257)', () => {
  it('a 304 stores a check row with the current time that points at the same archived forecast', async () => {
    const w = await company(`Not Modified Plow ${Date.now()}`);
    const [cell] = (await db().execute(sql`select nws_office as office, nws_grid_x as x, nws_grid_y as y from site where tenant_id = ${w.tenantId} and nws_office is not null limit 1`)) as unknown as { office: string; x: number; y: number }[];
    // Read by time: other files store rows for the same Lakewood cells at other demo-clock times.
    const at = async (iso: string) => (await db().execute(sql`select fetched_at, storage_path, sha256, summary from weather_snapshot where source = 'nws_grid' and office = ${cell!.office} and grid_x = ${cell!.x} and grid_y = ${cell!.y} and fetched_at = ${iso}::timestamptz order by id desc limit 1`) as unknown as { fetched_at: string; storage_path: string; sha256: string; summary: Record<string, unknown> }[])[0];
    const clockBefore = await providers.getSetting<string>('dev.clock');
    try {
      await providers.setSetting('dev.clock', '2025-12-12T18:00:00Z');
      await fetchCell(cell!.office, cell!.x, cell!.y);
      const first = (await db().execute(sql`select fetched_at, storage_path, sha256, summary from weather_snapshot where source = 'nws_grid' and office = ${cell!.office} and grid_x = ${cell!.x} and grid_y = ${cell!.y} and fetched_at <= '2025-12-12T18:00:00Z' order by fetched_at desc, id desc limit 1`) as unknown as { storage_path: string; sha256: string; summary: Record<string, unknown> }[])[0]!;
      const real = await providers.getProviders();
      const spy = vi.spyOn(providers, 'getProviders').mockResolvedValue({ ...real, weather: Object.assign(Object.create(Object.getPrototypeOf(real.weather)), real.weather, { fetchGridpoint: async () => ({ notModified: true as const, url: 'mock://not-modified' }) }) });
      try {
        await providers.setSetting('dev.clock', '2025-12-12T21:00:00Z');
        await fetchCell(cell!.office, cell!.x, cell!.y);
      } finally {
        spy.mockRestore();
      }
      const second = (await at('2025-12-12T21:00:00Z'))!;
      expect(second).toBeTruthy();
      expect(second.storage_path).toBe(first.storage_path);
      expect(second.sha256).toBe(first.sha256);
      expect(second.summary.not_modified).toBe(true);
      expect(second.summary.hourly).toEqual(first.summary.hourly);
    } finally {
      if (clockBefore) await providers.setSetting('dev.clock', clockBefore);
      else await db().execute(sql`delete from app_setting where key = 'dev.clock'`);
    }
  });
});
