import { createServer, type Server } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, eq, invoice_draft, message_log, and, run_stop, serviceDb, sql, storm, storm_run } from '@flake/db';
import { GET as lateCheckCron } from '@/app/api/cron/late-check/route';
import { logAdminView } from '@/lib/admin-companies';
import { idleStorms, NUDGE_HOURS } from '@/lib/idle-storms';
import { closeStormAndDraft } from '@/lib/storms';
import { decryptToken } from '@/lib/tokens';
import { processActions, resolveToken } from '@/lib/driver';
import { createStorm, ctxOf, drain, makeWorld, req, stopActions } from './helpers';

/** STAR's Dec 1 production QA of 249 and 250: issues 251, 252 and 253. */
afterAll(() => closeDb());
const db = () => serviceDb();
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

describe('the 5-minute late-check cron runs the whole check (251)', () => {
  it('closes a storm idle for 49 hours, with one office alert and no drafts', async () => {
    const w = await makeWorld();
    const st = await createStorm(ctxOf(w), { name: 'Forgotten', routeIds: [w.routeId], crewAssignments: {} });
    await db().update(storm).set({ started_at: hoursAgo(49) }).where(eq(storm.id, st.storm.id));
    process.env.CRON_SECRET ??= 'test-cron-secret';
    const res = await lateCheckCron(req('/api/cron/late-check', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }), {});
    expect(res.status).toBe(200);
    const body = await res.json();
    // Every step ran: the idle close, late lots, no-shows, long shifts, stale alerts.
    expect(Object.keys(body).sort()).toEqual(['alerts_expired', 'auto_closed', 'fatigue', 'late', 'no_show']);
    const [s] = await db().select().from(storm).where(eq(storm.id, st.storm.id));
    expect(s!.status).toBe('closed');
    expect(s!.closed_note).toMatch(/no visits in 48 h/);
    expect(await db().select().from(invoice_draft).where(eq(invoice_draft.storm_id, st.storm.id))).toEqual([]);
    await drain();
    const alerts = await db().select().from(message_log).where(and(eq(message_log.tenant_id, w.tenantId), eq(message_log.template, 'owner_alert')));
    expect(alerts.filter((m) => /no visits in 48 h|Closed/i.test(m.body ?? '') || JSON.stringify(m.related ?? {}).includes(st.storm.id))).toHaveLength(1);
  });

  it('still refuses a call without the cron secret', async () => {
    expect((await lateCheckCron(req('/api/cron/late-check'), {})).status).toBe(401);
  });
});

describe('closing a storm nobody worked (252)', () => {
  it('makes no drafts when it has no visit at all', async () => {
    const w = await makeWorld();
    const st = await createStorm(ctxOf(w), { name: 'Thrown away', routeIds: [w.routeId], crewAssignments: {} });
    await db().update(storm).set({ started_at: hoursAgo(13) }).where(eq(storm.id, st.storm.id));
    const out = await closeStormAndDraft(ctxOf(w), st.storm.id, false, { discard: true });
    expect(out.drafted).toBe(0);
    expect(await db().select().from(invoice_draft).where(eq(invoice_draft.storm_id, st.storm.id))).toEqual([]);
  });

  it('a plain Close of a storm with no visit still drafts, so the not-plowed card can record lots plowed on paper', async () => {
    const w = await makeWorld();
    const st = await createStorm(ctxOf(w), { name: 'Phones left home', routeIds: [w.routeId], crewAssignments: {} });
    const out = await closeStormAndDraft(ctxOf(w), st.storm.id, true);
    expect(out.drafted).toBeGreaterThan(0);
  });

  it('still drafts as before once there is a visit', async () => {
    const w = await makeWorld();
    const st = await createStorm(ctxOf(w), { name: 'Worked', routeIds: [w.routeId], crewAssignments: {} });
    const run = st.runs[0]!;
    const [stop] = await db().select().from(run_stop).where(eq(run_stop.storm_run_id, run.id));
    await processActions(await resolveToken(decryptToken(run.link_token_enc!)), stopActions(stop!.id, new Date()).actions as never);
    const out = await closeStormAndDraft(ctxOf(w), st.storm.id, true);
    expect(out.drafted).toBeGreaterThan(0);
  });

  it('a route handed out by hand counts as work: the storm is no longer idle', async () => {
    const w = await makeWorld();
    const st = await createStorm(ctxOf(w), { name: 'Handed out', routeIds: [w.routeId], crewAssignments: {} });
    await db().update(storm).set({ started_at: hoursAgo(NUDGE_HOURS + 1) }).where(eq(storm.id, st.storm.id));
    const idle = () => idleStorms({ tenantId: w.tenantId, hours: 0, snoozed: true });
    expect((await idle()).map((s) => s.id)).toContain(st.storm.id);
    await db().update(storm_run).set({ shared_by_hand_at: new Date().toISOString() }).where(eq(storm_run.storm_id, st.storm.id));
    expect((await idle()).map((s) => s.id)).not.toContain(st.storm.id);
  });
});

describe('the admin view log never holds anything up (253)', () => {
  let server: Server;
  afterAll(() => server?.close());

  it('gives up on a database that never answers, without throwing, and leaves the shared pool alone', async () => {
    // A server that accepts the connection and then says nothing, like the stalled insert on production.
    server = createServer((socket) => socket.on('data', () => {}));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = `postgres://u:p@127.0.0.1:${port}/db`;
    try {
      const started = Date.now();
      await expect(logAdminView('boss@example.com', '00000000-0000-4000-8000-000000000000', 'drivers', 500)).resolves.toBeUndefined();
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      process.env.DATABASE_URL = saved;
    }
    // The app's own pool is untouched and still answers.
    expect(((await db().execute(sql`select 1 as one`)) as unknown as { one: number }[])[0]!.one).toBe(1);
  });

  it('still writes the row when the database answers', async () => {
    const w = await makeWorld();
    await logAdminView('boss@example.com', w.tenantId, 'storms');
    const rows = (await db().execute(sql`select tab from admin_view_log where tenant_id = ${w.tenantId}`)) as unknown as { tab: string }[];
    expect(rows.map((r) => r.tab)).toEqual(['storms']);
  });
});
