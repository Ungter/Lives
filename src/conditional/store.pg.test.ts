import { readFile } from "node:fs/promises";
import { afterAll, describe, expect, it } from "vitest";
import { createPgTakeRepo } from "../api/repo.pg.js";
import { MIGRATIONS_DIR } from "../db/migrate.js";
import { createTestDb } from "../db/testing.js";
import { makeTakeId } from "../shared/ids.js";
import { createPgTriggerStore } from "../services/triggers.js";
import { createPgConditionalStore } from "./store.js";

const db = await createTestDb();
afterAll(() => db?.drop());

describe.skipIf(!db)("conditional triggers on Postgres (migration 030)", () => {
  const spec = { pair: "HBAR/USD", op: "<" as const, level: 0.05, expiresAt: "2030-01-01T00:00:00.000Z" };

  async function seed(status: "draft" | "armed" = "draft", network: "testnet" | "mainnet" = "testnet") {
    const repo = createPgTakeRepo(db!.pool);
    await repo.ensureUser("default");
    const id = makeTakeId();
    await repo.insertTake({ id, userId: "default", text: "buy the dip", network, amountUsd: 50, status, intake: { questions: [], clarifications: [], approval: "none", condition: spec } });
    return { repo, id, store: createPgConditionalStore(db!.pool) };
  }

  it("persists the spec in its own table and mirrors the take lifecycle", async () => {
    const { repo, id, store } = await seed();
    expect(await store.get(id)).toMatchObject({ state: "pending", mechanism: "watcher", spec });
    expect((await repo.getTake(id))?.intake.condition).toEqual(spec);
    await repo.setStatus(id, "armed");
    expect((await store.get(id))?.state).toBe("armed");
    await repo.setStatus(id, "expired");
    expect((await store.get(id))?.state).toBe("expired");
    expect((await repo.getTake(id))?.intake.condition).toEqual(spec); // still shown, no longer active
  });

  it("clearing the condition marks the trigger fired and hides the condition", async () => {
    const { repo, id, store } = await seed("armed");
    await repo.setStatus(id, "armed");
    const take = (await repo.getTake(id))!;
    await repo.setIntake(id, { ...take.intake, condition: undefined });
    await repo.setStatus(id, "open");
    expect((await store.get(id))?.state).toBe("fired");
    expect((await repo.getTake(id))?.intake.condition).toBeUndefined();
  });

  it("transition succeeds for exactly one of several concurrent callers", async () => {
    const { repo, id, store } = await seed();
    await repo.setStatus(id, "armed");
    const wins = await Promise.all([1, 2, 3, 4].map(() => store.transition(id, "cancelled", "owner")));
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await store.get(id)).toMatchObject({ state: "cancelled", detail: "owner" });
    expect(await store.transition(id, "fired")).toBe(false);
  });

  it("the price watcher's store skips SODAX limit orders; listArmed filters by mechanism and network", async () => {
    const a = await seed("armed", "mainnet");
    const b = await seed("armed", "mainnet");
    await a.repo.setStatus(a.id, "armed");
    await b.repo.setStatus(b.id, "armed");
    await a.store.setMechanism(b.id, "sodax_limit", "limit order");
    await a.store.recordIntent(b.id, { intentId: "0xabc", request: { params: { deadline: "0" } }, status: "pending" });
    const watched = await createPgTriggerStore(db!.pool, "mainnet").listArmed();
    expect(watched).toContain(a.id);
    expect(watched).not.toContain(b.id);
    const limits = await a.store.listArmed("sodax_limit", "mainnet");
    expect(limits.map((r) => r.takeId)).toContain(b.id);
    expect(limits.find((r) => r.takeId === b.id)).toMatchObject({ intentId: "0xabc", intent: { params: { deadline: "0" } } });
    expect(await a.store.listArmed("sodax_limit", "testnet")).toEqual([]);
  });

  it("reads a pre-migration watcher_state entry as a fallback and backfills it from the migration SQL", async () => {
    const { repo, id } = await seed("armed");
    await repo.setStatus(id, "armed");
    // Rewind to the stopgap layout: condition inside the api:intake document, no trigger row.
    await db!.pool.query("DELETE FROM conditional_triggers WHERE take_id = $1", [id]);
    await db!.pool.query("UPDATE watcher_state SET value = $2::jsonb WHERE key = $1", [
      `api:intake:${id}`,
      JSON.stringify({ questions: [], clarifications: [], approval: "none", condition: spec }),
    ]);
    expect((await repo.getTake(id))?.intake.condition).toEqual(spec);

    const sql = await readFile(`${MIGRATIONS_DIR}/030_conditional_takes.sql`, "utf8");
    await db!.pool.query(sql.slice(sql.indexOf("INSERT INTO conditional_triggers")));
    expect(await createPgConditionalStore(db!.pool).get(id)).toMatchObject({ state: "armed", mechanism: "watcher", spec });
    // idempotent
    await db!.pool.query(sql.slice(sql.indexOf("INSERT INTO conditional_triggers")));
  });
});
