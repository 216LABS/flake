import { and, eq, sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

export * as schema from './schema';
export * from './schema';
export { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql } from 'drizzle-orm';

/** A visit the driver took back with Undo. It stays on record but never counts as work done. */
export const visitNotVoided = sql`not exists (select 1 from visit_correction vc where vc.visit_id = ${schema.visit.id} and vc.field = 'voided' and vc.new_value = 'true'::jsonb)`;

export type Db = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Conn = Db | Tx;

const globalForDb = globalThis as unknown as { __flakeSql?: postgres.Sql; __flakeDb?: Db };

/** The server connection. It bypasses RLS, so every query through it needs an explicit tenant filter. */
export function serviceDb(): Db {
  if (!globalForDb.__flakeDb) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set');
    // Issue 255: a connection that can't be made in 10 s fails instead of waiting; idle connections close after 20 s and
    // every connection is replaced after 30 min, so one wedged behind the pooler doesn't live for the whole instance.
    globalForDb.__flakeSql = postgres(url, {
      prepare: false,
      max: Number(process.env.DB_POOL_MAX ?? 10),
      connect_timeout: 10,
      idle_timeout: 20,
      max_lifetime: 30 * 60,
      onnotice: () => {},
    });
    globalForDb.__flakeDb = drizzle(globalForDb.__flakeSql, { schema });
  }
  return globalForDb.__flakeDb;
}

export async function closeDb(): Promise<void> {
  await globalForDb.__flakeSql?.end({ timeout: 5 });
  globalForDb.__flakeSql = undefined;
  globalForDb.__flakeDb = undefined;
}

/**
 * How long one office query may run, and how long its transaction may sit idle, before Postgres cancels it (issue 255).
 * Set per transaction, so it works through Supabase's transaction pooler, which drops connection-level settings.
 * `DB_STATEMENT_TIMEOUT_MS` overrides it (tests use a short one).
 */
export const statementTimeoutMs = () => Number(process.env.DB_STATEMENT_TIMEOUT_MS ?? 15_000);

/**
 * Runs `fn` in a transaction as the signed-in Supabase user, with RLS enforced by Postgres.
 * This is the only path office requests use to read and write tenant data.
 */
export async function withUser<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return serviceDb().transaction(async (tx) => {
    const claims = JSON.stringify({ sub: userId, role: 'authenticated' });
    const limit = `${statementTimeoutMs()}ms`;
    const idle = `${statementTimeoutMs() * 2}ms`;
    await tx.execute(sql`select set_config('request.jwt.claims', ${claims}, true), set_config('role', 'authenticated', true),
      set_config('statement_timeout', ${limit}, true), set_config('idle_in_transaction_session_timeout', ${idle}, true)`);
    return fn(tx);
  });
}

/**
 * Inside withUser, runs writes as the server connection instead of the signed-in user. For tables whose money or
 * signature columns users may read but not write (invoice_draft, contract acceptance). RLS no longer guards those
 * writes, so this first checks, as the user, that they are an owner or dispatcher of the tenant; viewers and other
 * companies are refused with the same "not allowed" RLS would give. The caller scopes every write to that tenant. A
 * throw aborts the whole transaction, so there is no role to restore on that path.
 */
export async function asService<T>(tx: Tx, tenantId: string, fn: () => Promise<T>): Promise<T> {
  const [can] = (await tx.execute(sql`select ${tenantId}::uuid in (select private.auth_write_tenant_ids()) as ok`)) as unknown as { ok: boolean }[];
  if (!can?.ok) throw Object.assign(new Error('Not allowed'), { code: '42501' });
  await tx.execute(sql`set local role none`);
  const out = await fn();
  await tx.execute(sql`set local role authenticated`);
  return out;
}

/**
 * Scoped queries for driver link tokens. Driver requests have no Supabase user, so they use the service
 * connection. Going through this helper keeps a tenant filter on every read (BUILD_SPEC section 2).
 */
/** The visit's stop belongs to this run, now or before it was moved. */
export const visitOnRun = (runId: string) => sql`exists (select 1 from run_stop rs where rs.id = ${schema.visit.run_stop_id} and (rs.storm_run_id = ${runId} or ${runId}::uuid = any(rs.previous_run_ids)))`;

export function driverScope(db: Conn, scope: { tenantId: string; runId: string; crewId: string | null; stormId: string }) {
  return {
    ...scope,
    db,
    stops: () => db.select().from(schema.run_stop).where(and(eq(schema.run_stop.tenant_id, scope.tenantId), eq(schema.run_stop.storm_run_id, scope.runId))),
    /** A stop this run holds now or held before it was moved. Anything else is out of scope. */
    stop: async (stopId: string) => {
      const rows = await db
        .select()
        .from(schema.run_stop)
        .where(and(eq(schema.run_stop.tenant_id, scope.tenantId), eq(schema.run_stop.id, stopId), sql`(${schema.run_stop.storm_run_id} = ${scope.runId} or ${scope.runId}::uuid = any(${schema.run_stop.previous_run_ids}))`));
      return rows[0] ?? null;
    },
    /**
     * A visit started on one of this run's stops, by whoever held the run then. The office can swap a run's driver
     * while the first one is on a lot (issue 154): that driver still finishes their own visit from the same link.
     */
    visit: async (clientUuid: string) => {
      const rows = await db.select().from(schema.visit).where(and(eq(schema.visit.tenant_id, scope.tenantId), eq(schema.visit.client_uuid, clientUuid), visitOnRun(scope.runId)));
      return rows[0] ?? null;
    },
  };
}
export type DriverScope = ReturnType<typeof driverScope>;
