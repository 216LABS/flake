import { afterAll, describe, expect, it } from 'vitest';
import { closeDb } from '@flake/db';
import { GET as lateCheckCron } from '@/app/api/cron/late-check/route';
import { GET as health } from '@/app/api/health/route';
import { cronRun, cronStatus, staleAfterMin } from '@/lib/cron-status';
import { getSetting, setSetting } from '@/lib/providers';
import { req } from './helpers';

/** Issue 256: every scheduled route records how it went, and a failing or late one is reported. */
afterAll(() => closeDb());
const minsAgo = (m: number) => new Date(Date.now() - m * 60000).toISOString();
const stateOf = async (route: string) => (await cronStatus()).find((s) => s.route === route)!;

describe('scheduled route status (256)', () => {
  it('a run that works is recorded as ok', async () => {
    expect(await cronRun('reports', async () => 'done')).toBe('done');
    const s = await stateOf('reports');
    expect(s.state).toBe('ok');
    expect(s.last_ok_min).toBe(0);
  });

  it('a run that throws is recorded as failing with its error, and still throws', async () => {
    await expect(cronRun('reports', async () => { throw new Error('reports broke'); })).rejects.toThrow('reports broke');
    const s = await stateOf('reports');
    expect(s.state).toBe('failing');
    expect(s.error).toBe('reports broke');
    // The next good run clears it.
    await cronRun('reports', async () => null);
    expect((await stateOf('reports')).state).toBe('ok');
  });

  it('a route with no success for three intervals is late', async () => {
    expect(staleAfterMin(15)).toBe(47);
    await setSetting('cron.weather', { ok_at: minsAgo(50), failed_at: null, error: null });
    expect((await stateOf('weather')).state).toBe('stale');
    await setSetting('cron.weather', { ok_at: minsAgo(10), failed_at: null, error: null });
    expect((await stateOf('weather')).state).toBe('ok');
  });

  it('a route never seen is late only once watching has gone on long enough', async () => {
    const before = await getSetting('cron.watch_started');
    try {
      await setSetting('cron.nohrsc', { ok_at: null, failed_at: null, error: null });
      await setSetting('cron.watch_started', minsAgo(10));
      expect((await stateOf('nohrsc')).state).toBe('ok');
      await setSetting('cron.watch_started', minsAgo(20 * 60));
      expect((await stateOf('nohrsc')).state).toBe('stale');
    } finally {
      await setSetting('cron.watch_started', before ?? minsAgo(0));
      await setSetting('cron.nohrsc', { ok_at: minsAgo(0), failed_at: null, error: null });
    }
  });

  it('the late-check cron records its run', async () => {
    process.env.CRON_SECRET ??= 'test-cron-secret';
    const res = await lateCheckCron(req('/api/cron/late-check', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }), {});
    expect(res.status).toBe(200);
    const s = await stateOf('late-check');
    expect(s.last_ok_min).toBe(0);
  });

  it('health lists each route by name and state only, and stays 200 outside production', async () => {
    const res = await health(req('/api/health'));
    const body = await res.json();
    expect(body.scheduled_ok).toBe(true);
    expect(body.scheduled.map((s: { route: string }) => s.route).sort()).toEqual(['jobs', 'late-check', 'nohrsc', 'reports', 'weather']);
    for (const s of body.scheduled) expect(Object.keys(s).sort()).toEqual(['last_ok_min', 'route', 'state']);
  });
});
