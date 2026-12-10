import pg from "pg";
import { config } from "../config.js";

// Return int8 (COUNT etc.) as numbers; our counts are tiny.
pg.types.setTypeParser(20, (v) => Number(v));

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
});

export type Db = pg.PoolClient;

/**
 * Run `fn` in a transaction as `userId`.
 *
 * `app.user_id` is set with set_config(..., is_local=true) so it lives only for this
 * transaction and can never leak to the next request that reuses the pooled connection.
 * Every user-data table has FORCE ROW LEVEL SECURITY keyed on this value, so even a buggy
 * query (missing WHERE user_id = ...) cannot read or write another user's rows.
 */
export async function withUser<T>(userId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Queries on tables without RLS (users, sessions). Never use for user content. */
export async function withoutUser<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

/** pgvector literal: '[0.1,0.2,...]' */
export function toVector(v: number[] | Float32Array): string {
  return `[${Array.from(v).join(",")}]`;
}
