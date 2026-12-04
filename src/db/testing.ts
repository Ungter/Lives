// Test helper for DB-backed tests: an isolated schema (migrated) on the local Postgres, or undefined when it is unreachable.
//
//   const db = await createTestDb();            // top-level await
//   describe.skipIf(!db)("thing", () => { ... db!.pool.query(...) ... });
//   afterAll(() => db?.drop());
//
// Each call gets its own schema so test files can run in parallel without clobbering each other.
import { randomBytes } from "node:crypto";
import { parseEnv } from "../config/env.js";
import { createPool, isDatabaseReachable, type Db } from "./client.js";
import { migrate } from "./migrate.js";

export interface TestDb {
  pool: Db;
  schema: string;
  /** Drops the schema and closes the pool. */
  drop(): Promise<void>;
}

function databaseUrl(): string {
  try {
    process.loadEnvFile();
  } catch {
    // no .env: use the process environment or the default URL
  }
  return parseEnv(process.env).DATABASE_URL;
}

export async function createTestDb(): Promise<TestDb | undefined> {
  const url = databaseUrl();
  const admin = createPool(url, { max: 1, connectionTimeoutMillis: 1_500 });
  try {
    if (!(await isDatabaseReachable(admin, 2_000))) return undefined;
    const schema = `t_${randomBytes(6).toString("hex")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = createPool(url, { options: `-c search_path=${schema},public`, max: 4 });
    try {
      await migrate(pool);
    } catch (err) {
      await pool.end().catch(() => undefined);
      await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
      throw err;
    }
    return {
      pool,
      schema,
      async drop() {
        await pool.end().catch(() => undefined);
        const cleanup = createPool(url, { max: 1 });
        try {
          await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        } finally {
          await cleanup.end();
        }
      },
    };
  } catch (err) {
    if (err instanceof Error && /ECONNREFUSED|ENOTFOUND|password authentication|timeout/i.test(err.message)) return undefined;
    throw err;
  } finally {
    await admin.end().catch(() => undefined);
  }
}
