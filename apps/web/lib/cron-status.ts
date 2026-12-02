import { app_setting, serviceDb, sql } from '@flake/db';
import { log } from './log';
import { setSetting } from './providers';

/**
 * Issue 256: every route pg_cron calls records when it last worked and when it last failed, so a route that breaks or
 * stops being called shows up in /api/health and on the admin Companies page. Before this, health watched only the job
 * queue, and the late check ran half its steps in production for weeks without anyone knowing (issue 251).
 *
 * Intervals match packages/db/sql/schedule_jobs.sql.
 */
export const CRON_ROUTES = {
  jobs: { name: 'Job queue', every_min: 2 },
  'late-check': { name: 'Late check', every_min: 5 },
  weather: { name: 'Weather', every_min: 15 },
  reports: { name: 'Reports', every_min: 15 },
  nohrsc: { name: 'Snowfall totals', every_min: 360 },
} as const;
export type CronRoute = keyof typeof CRON_ROUTES;

interface CronRecord { ok_at: string | null; failed_at: string | null; error: string | null }
export type CronState = 'ok' | 'failing' | 'stale';
export interface CronStatus { route: CronRoute; name: string; every_min: number; last_ok_min: number | null; state: CronState; error: string | null }

const KEY = (r: CronRoute) => `cron.${r}`;
const WATCH = 'cron.watch_started';

/** Stale after three missed runs, plus a couple of minutes for pg_net's own delay. */
export const staleAfterMin = (every: number) => every * 3 + 2;

async function record(routeName: CronRoute, error?: unknown) {
  const db = serviceDb();
  const rows = await db.select().from(app_setting).where(sql`${app_setting.key} like 'cron.%'`);
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const last = (map.get(KEY(routeName)) as CronRecord | undefined) ?? { ok_at: null, failed_at: null, error: null };
  const now = new Date().toISOString();
  const next: CronRecord = error === undefined
    ? { ...last, ok_at: now }
    : { ...last, failed_at: now, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  await setSetting(KEY(routeName), next);
  if (!map.has(WATCH)) await setSetting(WATCH, now);
}

/**
 * Runs one scheduled route's work and records the outcome. Recording never changes the result: if the database can't
 * take the record, the route still answers as it would have.
 */
export async function cronRun<T>(routeName: CronRoute, fn: () => Promise<T>): Promise<T> {
  let out: T;
  try {
    out = await fn();
  } catch (err) {
    await record(routeName, err).catch((e: unknown) => log.error('cron record failed', e, { route: routeName }));
    throw err;
  }
  await record(routeName).catch((e: unknown) => log.error('cron record failed', e, { route: routeName }));
  return out;
}

/**
 * Each route's state. Failing: its last run errored. Stale: no success for three intervals, counted from when the
 * route last worked, or from when watching began for a route that never has. A route never seen before watching began
 * isn't stale yet, so a fresh database or a laptop without pg_cron reads as fine.
 */
export async function cronStatus(now = Date.now()): Promise<CronStatus[]> {
  const rows = await serviceDb().select().from(app_setting).where(sql`${app_setting.key} like 'cron.%'`);
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const watch = typeof map.get(WATCH) === 'string' ? (map.get(WATCH) as string) : null;
  const mins = (iso: string | null) => (iso ? Math.round((now - Date.parse(iso)) / 60000) : null);
  return (Object.keys(CRON_ROUTES) as CronRoute[]).map((r) => {
    const { name, every_min } = CRON_ROUTES[r];
    const rec = (map.get(KEY(r)) as CronRecord | undefined) ?? { ok_at: null, failed_at: null, error: null };
    const failing = Boolean(rec.failed_at && (!rec.ok_at || rec.failed_at > rec.ok_at));
    const since = mins(rec.ok_at ?? watch);
    const stale = since !== null && since > staleAfterMin(every_min);
    return { route: r, name, every_min, last_ok_min: mins(rec.ok_at), state: failing ? 'failing' : stale ? 'stale' : 'ok', error: failing ? rec.error : null };
  });
}
