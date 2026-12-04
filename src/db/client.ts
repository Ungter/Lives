// pg Pool from DATABASE_URL, a transaction helper and pgvector encoding.
import pg from "pg";
import { loadEnv } from "../config/env.js";

export type Db = pg.Pool;
export type DbClient = pg.PoolClient;
/** Anything that can run a query: a Pool, a PoolClient, or the `tx` handed out by withTransaction. */
export type Queryable = Pick<pg.Pool, "query">;

// numeric/int8 stay strings (exact); bigint-safe code converts explicitly.

let shared: Db | undefined;

export function createPool(connectionString: string, options: pg.PoolConfig = {}): Db {
  const pool = new pg.Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, ...options });
  // An idle client dying must not crash the process.
  pool.on("error", () => undefined);
  return pool;
}

/** Process-wide pool from DATABASE_URL. */
export function getPool(): Db {
  shared ??= createPool(loadEnv().DATABASE_URL);
  return shared;
}

export async function closePool(): Promise<void> {
  const pool = shared;
  shared = undefined;
  await pool?.end();
}

/** Runs `fn` in a transaction; rolls back on throw. */
export async function withTransaction<T>(pool: Db, fn: (tx: DbClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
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

/** True when `SELECT 1` succeeds within the timeout. Never throws. */
export async function isDatabaseReachable(pool: Db = getPool(), timeoutMs = 2_000): Promise<boolean> {
  try {
    await Promise.race([
      pool.query("SELECT 1"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), timeoutMs).unref()),
    ]);
    return true;
  } catch {
    return false;
  }
}

/** pgvector text literal for a `$n::vector` parameter, e.g. "[0.1,0.2]". */
export function vectorToSql(vector: readonly number[]): string {
  if (vector.some((n) => !Number.isFinite(n))) throw new RangeError("vector contains a non-finite number");
  return `[${vector.join(",")}]`;
}

export function vectorFromSql(text: string): number[] {
  return JSON.parse(text) as number[];
}
