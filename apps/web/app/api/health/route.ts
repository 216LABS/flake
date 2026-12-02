import { serviceDb, sql } from '@flake/db';
import { NextResponse } from 'next/server';
import { cronStatus } from '@/lib/cron-status';
import { isProd } from '@/lib/env';
import { clientIp, rateLimit } from '@/lib/http';
import { getSetting } from '@/lib/providers';

export const dynamic = 'force-dynamic';

/**
 * pg_cron calls the worker every 2 minutes in production, and a few calls fail in transit (see docs/DEPLOY.md). Two
 * misses in a row are normal enough; three means something is really stuck.
 */
const WORKER_LATE_MIN = 7;
/** A job that could have run this long ago and still hasn't means the queue is backed up. */
const QUEUE_LATE_MIN = 15;

/**
 * For a free uptime monitor (UptimeRobot, Better Stack) to poll. 200 when the database answers and background work
 * is moving, 503 otherwise, so the monitor can text the owner at 4 AM. It reports timings only, nothing private.
 */
export async function GET(req: Request) {
  try {
    await rateLimit(`health:${clientIp(req) ?? 'unknown'}`, 60, 60_000);
  } catch {
    return NextResponse.json({ ok: false, error: 'Too many requests' }, { status: 429 });
  }
  const minutesAgo = (iso: string | null | undefined) => (iso ? Math.round((Date.now() - Date.parse(iso)) / 60000) : null);
  let db = false;
  let oldest: number | null = null;
  try {
    const [row] = (await serviceDb().execute(sql`select min(run_at) as oldest from job where done_at is null and dead_at is null and run_at <= now()`)) as unknown as { oldest: string | Date | null }[];
    db = true;
    oldest = minutesAgo(row?.oldest ? new Date(row.oldest).toISOString() : null);
  } catch {
    // The database didn't answer; db stays false.
  }
  const runs = db ? ((await getSetting<string[]>('worker.runs').catch(() => null)) ?? []) : [];
  const worker = minutesAgo(runs[runs.length - 1]);
  // Only production has the every-minute schedule; a laptop drains the queue with its own ticker.
  const workerOk = !isProd() || (worker !== null && worker <= WORKER_LATE_MIN);
  const queueOk = oldest === null || oldest <= QUEUE_LATE_MIN;
  const ok = db && workerOk && queueOk;
  // Each scheduled route (issue 256). Route names and minutes only. A stale or failing route doesn't make this a 503:
  // the app is up, and a 503 would post an outage on the public status page. The uptime workflow files it on its own.
  const scheduled = db ? await cronStatus().catch(() => []) : [];
  const scheduledOk = !isProd() || scheduled.every((s) => s.state === 'ok');
  return NextResponse.json(
    {
      ok, database: db ? 'up' : 'down', worker_last_run_min: worker, oldest_waiting_job_min: oldest,
      scheduled_ok: scheduledOk, scheduled: scheduled.map((s) => ({ route: s.route, state: s.state, last_ok_min: s.last_ok_min })),
      checked_at: new Date().toISOString(),
    },
    { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
  );
}
