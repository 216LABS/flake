import { serviceDb, sql, storm, tenant, eq, and, withUser } from '@flake/db';
import { baseUrl } from './env';
import { HttpError } from './http';
import { notifyOffice } from './messaging';
import type { Ctx } from './storms';

/**
 * Storms left running with nothing done on them (issue 249). A test storm started at 9 PM and forgotten keeps late
 * alerts and radar fetches going, and a real storm started beside it next week is confusing. After 12 hours with no
 * visits and no driver opening a link, the office is asked to close it; after 48, Flake closes it itself. A storm with
 * any visit or any driver activity is never touched.
 */
export const NUDGE_HOURS = 12;
export const AUTO_CLOSE_HOURS = 48;
export const SNOOZE_HOURS = 24;

export interface IdleStorm { id: string; tenant_id: string; name: string; started_at: string }

/**
 * Nothing has happened on it: no visit, no driver opened a link, no driver tapped anything, and no route handed out by
 * hand (issue 252: a storm whose links were just texted from the office phone is being worked).
 */
const NOTHING_DONE = sql`not exists (select 1 from visit v where v.storm_id = st.id)
  and not exists (select 1 from storm_run r where r.storm_id = st.id and (r.link_opened_at is not null or r.shared_by_hand_at is not null))
  and not exists (select 1 from driver_action a join storm_run r on r.id = a.storm_run_id where r.storm_id = st.id)`;

/**
 * Active storms with nothing done on them, started more than `hours` ago. A storm the office said to keep open is left
 * out until its snooze ends, unless `snoozed` asks for those too (the Start storm dialog offers them all).
 */
export async function idleStorms(opts: { tenantId?: string; hours: number; snoozed?: boolean }): Promise<IdleStorm[]> {
  return (await serviceDb().execute(sql`
    select st.id, st.tenant_id, st.name, st.started_at from storm st
    where st.status = 'active' and st.started_at < now() - make_interval(hours => ${opts.hours})
      ${opts.tenantId ? sql`and st.tenant_id = ${opts.tenantId}` : sql``}
      ${opts.snoozed ? sql`` : sql`and (st.nudge_snoozed_until is null or st.nudge_snoozed_until < now())`}
      and ${NOTHING_DONE}
    order by st.started_at`)) as unknown as IdleStorm[];
}

/** "Keep it open": the nudge goes quiet for a day, and the automatic close waits with it. */
export async function snoozeStorm(ctx: Ctx, stormId: string) {
  return withUser(ctx.userId, async (tx) => {
    const [s] = await tx.update(storm).set({ nudge_snoozed_until: new Date(Date.now() + SNOOZE_HOURS * 3600_000).toISOString() })
      .where(and(eq(storm.id, stormId), eq(storm.status, 'active'))).returning({ id: storm.id, until: storm.nudge_snoozed_until });
    if (!s) throw new HttpError(409, 'This storm is already closed.', 'closed');
    return s;
  });
}

/**
 * Part of storm.late_check: closes every storm idle for 48 hours. No drafts (it has no visits) and nothing to
 * customers; the office gets one alert saying so, and can reopen it from its page.
 */
export async function autoCloseIdleStorms(): Promise<number> {
  const db = serviceDb();
  let closed = 0;
  for (const s of await idleStorms({ hours: AUTO_CLOSE_HOURS })) {
    const note = `Closed by Flake: no visits in ${AUTO_CLOSE_HOURS} h`;
    // Conditional, so a driver who starts work in the meantime, or the office closing it first, wins.
    const done = (await db.execute(sql`update storm st set status = 'closed', closed_at = now(), closed_note = ${note}
      where st.id = ${s.id} and st.status = 'active' and (st.nudge_snoozed_until is null or st.nudge_snoozed_until < now()) and ${NOTHING_DONE}
      returning st.id`)) as unknown as { id: string }[];
    if (!done.length) continue;
    closed++;
    // Links stay alive a day after close, like an office close; an alert for its own lots is settled with it.
    await db.execute(sql`update storm_run set link_expires_at = now() + interval '24 hours' where storm_id = ${s.id}`);
    await db.execute(sql`update trigger_alert set status = 'dispatched' where tenant_id = ${s.tenant_id} and status = 'open' and site_ids <@ (
      select coalesce(array_agg(rs.site_id), '{}') from run_stop rs join storm_run r on r.id = rs.storm_run_id where r.storm_id = ${s.id})`);
    const [t] = await db.select().from(tenant).where(eq(tenant.id, s.tenant_id));
    if (t) {
      await notifyOffice(t, {
        subject: `Flake closed ${s.name}`,
        headline: `${s.name} had no visits and no driver activity in ${AUTO_CLOSE_HOURS} hours, so Flake closed it. Nothing was billed and no customer was told. Reopen it from its page if you still need it.`,
        link: `${baseUrl()}/storms/${s.id}`,
        key: `storm_auto_closed:${s.id}`,
        related: { storm_id: s.id },
      });
    }
  }
  return closed;
}
