import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { closeDb, serviceDb, sql, withUser } from '@flake/db';
import { makeWorld } from './helpers';

/** Issue 255: one stuck query can't hold a connection for minutes or wedge other requests. */
afterAll(() => closeDb());
afterEach(() => {
  delete process.env.DB_STATEMENT_TIMEOUT_MS;
});

const codeOf = (e: unknown) => {
  const err = e as { code?: string; cause?: { code?: string } };
  return err.cause?.code ?? err.code;
};

describe('query time limits (255)', () => {
  it('an office query that runs past the limit is cancelled quickly, and the connection is usable again', async () => {
    const w = await makeWorld();
    process.env.DB_STATEMENT_TIMEOUT_MS = '300';
    const started = Date.now();
    const err = await withUser(w.userId, (tx) => tx.execute(sql`select pg_sleep(3)`)).catch((e: unknown) => e);
    expect(codeOf(err)).toBe('57014');
    expect(Date.now() - started).toBeLessThan(2000);
    const [row] = (await serviceDb().execute(sql`select 1 as one`)) as unknown as { one: number }[];
    expect(row!.one).toBe(1);
  });

  it('a normal office query is not affected by the limit', async () => {
    const w = await makeWorld();
    const rows = await withUser(w.userId, (tx) => tx.execute(sql`select current_setting('statement_timeout') as limit`));
    expect((rows as unknown as { limit: string }[])[0]!.limit).toBe('15s');
  });

  it('other requests keep answering while one connection is stuck', async () => {
    const stuck = serviceDb().execute(sql`select pg_sleep(1.5)`);
    const started = Date.now();
    await Promise.all(Array.from({ length: 5 }, () => serviceDb().execute(sql`select 1`)));
    expect(Date.now() - started).toBeLessThan(1000);
    await stuck;
  });

  it('new connections get the database-wide backstop', async () => {
    await closeDb();
    const [row] = (await serviceDb().execute(sql`select current_setting('statement_timeout') as limit, current_setting('idle_in_transaction_session_timeout') as idle`)) as unknown as { limit: string; idle: string }[];
    expect(row!.limit).toBe('1min');
    expect(row!.idle).toBe('2min');
  });
});
