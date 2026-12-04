// Applies src/db/migrations/*.sql in filename order, each in its own transaction, tracked in schema_migrations.
// Usage: npm run db:migrate
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadEnv } from "../config/env.js";
import { closePool, getPool, withTransaction, type Db } from "./client.js";

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "migrations");

/** Arbitrary constant: serializes concurrent migrators with a Postgres advisory lock. */
const LOCK_KEY = 7_265_100_001;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

const checksum = (sql: string) => createHash("sha256").update(sql).digest("hex");

export async function migrate(pool: Db, dir: string = MIGRATIONS_DIR): Promise<MigrationResult> {
  const files = (await readdir(dir)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  const lock = await pool.connect();
  try {
    await lock.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    await lock.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const done = new Map(
      (await lock.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations")).rows.map((r) => [r.name, r.checksum]),
    );
    const result: MigrationResult = { applied: [], skipped: [] };
    for (const file of files) {
      const sql = await readFile(join(dir, file), "utf8");
      const sum = checksum(sql);
      const previous = done.get(file);
      if (previous !== undefined) {
        if (previous !== sum) throw new Error(`migration ${file} was modified after it was applied; add a new migration instead`);
        result.skipped.push(file);
        continue;
      }
      await withTransaction(pool, async (tx) => {
        await tx.query(sql);
        await tx.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [file, sum]);
      });
      result.applied.push(file);
    }
    return result;
  } finally {
    await lock.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
    lock.release();
  }
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  try {
    loadEnv();
    const result = await migrate(getPool());
    console.log(`migrations applied: ${result.applied.length ? result.applied.join(", ") : "none"}; already applied: ${result.skipped.length}`);
  } catch (err) {
    console.error(`migration failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
