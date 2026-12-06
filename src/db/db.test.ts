import { afterAll, describe, expect, it } from "vitest";
import { vectorFromSql, vectorToSql, withTransaction } from "./client.js";
import { migrate } from "./migrate.js";
import { createTestDb } from "./testing.js";

const db = await createTestDb();
afterAll(() => db?.drop());

const TAKE = `0x${"11".repeat(32)}`;

describe("pgvector helpers", () => {
  it("encodes and decodes vectors", () => {
    expect(vectorToSql([0.5, -1, 2])).toBe("[0.5,-1,2]");
    expect(vectorFromSql("[0.5,-1,2]")).toEqual([0.5, -1, 2]);
    expect(() => vectorToSql([Number.NaN])).toThrow(RangeError);
  });
});

describe.skipIf(!db)("schema (local Postgres)", () => {
  const pool = () => db!.pool;

  it("creates every PROPOSAL section 8 table", async () => {
    const { rows } = await pool().query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
      [db!.schema],
    );
    const names = new Set(rows.map((r) => r.table_name));
    for (const table of [
      "users", "profiles", "vaults", "takes", "theses", "kill_conditions", "legs", "executions", "rule_modules",
      "flash_runs", "bonzo_positions", "graph_nodes", "graph_ops", "history_turns",
      "memories", "memory_diffs", "skills", "mentions", "x402_payments", "hcs_messages", "schema_migrations",
    ]) {
      expect(names.has(table), table).toBe(true);
    }
    // Polymarket (dropped, 039_drop_polymarket.sql)
    for (const table of ["poly_orders", "poly_fills", "poly_positions", "poly_float_ledger", "bridge_transfers"]) expect(names.has(table), table).toBe(false);
  });

  it("is idempotent", async () => {
    const again = await migrate(pool());
    expect(again.applied).toEqual([]);
    expect(again.skipped).toContain("001_init.sql");
  });

  it("indexes memories with HNSW and GIN", async () => {
    const { rows } = await pool().query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'memories'", [db!.schema]);
    const defs = rows.map((r) => r.indexdef).join("\n");
    expect(defs).toMatch(/USING hnsw \(embedding vector_cosine_ops\)/);
    expect(defs).toMatch(/USING gin \(tsv\)/);
  });

  it("enforces unique idempotency keys and mention post ids", async () => {
    await pool().query("INSERT INTO users (id) VALUES ('u1')");
    await pool().query("INSERT INTO takes (id, user_id, text, network, amount_usd) VALUES ($1, 'u1', 'hbar up', 'testnet', 10)", [TAKE]);
    const insertExec = () =>
      pool().query("INSERT INTO executions (take_id, step_id, idempotency_key, kind) VALUES ($1, 's1', 'take:s1', 'evm')", [TAKE]);
    await insertExec();
    await expect(insertExec()).rejects.toMatchObject({ code: "23505" });
    await pool().query("INSERT INTO mentions (post_id, command) VALUES ('p1', 'in 10')");
    await expect(pool().query("INSERT INTO mentions (post_id, command) VALUES ('p1', 'in 10')")).rejects.toMatchObject({ code: "23505" });
  });

  it("rejects malformed take ids and bad statuses", async () => {
    await expect(pool().query("INSERT INTO takes (id, user_id, text, network, amount_usd) VALUES ('0x12', 'u1', 't', 'testnet', 1)")).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool().query("INSERT INTO takes (id, user_id, text, status, network, amount_usd) VALUES ($1, 'u1', 't', 'weird', 'testnet', 1)", [`0x${"22".repeat(32)}`]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("stores embeddings and generates the tsvector", async () => {
    const vec = vectorToSql(Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)));
    await pool().query(
      "INSERT INTO memories (user_id, kind, text, embedding, provenance) VALUES ('u1', 'lesson', 'HBAR rallies fade on ETF news', $1::vector, 'inferred')",
      [vec],
    );
    const { rows } = await pool().query<{ hit: boolean; dist: number }>(
      "SELECT tsv @@ plainto_tsquery('english', 'rally') AS hit, embedding <=> $1::vector AS dist FROM memories",
      [vec],
    );
    expect(rows[0]?.hit).toBe(true);
    expect(Number(rows[0]?.dist)).toBeCloseTo(0, 6);
  });

  it("rolls back failed transactions", async () => {
    await expect(
      withTransaction(pool(), async (tx) => {
        await tx.query("INSERT INTO users (id) VALUES ('rolled-back')");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const { rows } = await pool().query("SELECT 1 FROM users WHERE id = 'rolled-back'");
    expect(rows).toHaveLength(0);
  });
});
