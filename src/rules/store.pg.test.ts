import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgTakeRepo } from "../api/repo.pg.js";
import { createTestDb } from "../db/testing.js";
import { makeTakeId } from "../shared/ids.js";
import type { KillCondition } from "../shared/schemas.js";
import { createMemoryRuleStore, createPgRuleStore } from "./store.js";

const db = await createTestDb();
afterAll(() => db?.drop());

const CONDITIONS: KillCondition[] = [
  { kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.05 },
  { kind: "evidence", convictionBelow: 0.3 },
  { kind: "timeAfter", unix: 1_900_000_000 },
];
const MODULE = "0x00000000000000000000000000000000000c10E1";

describe.skipIf(!db)("pg rule store", () => {
  let takeId = "";

  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id, autonomy_level) VALUES ('default', 'auto')");
    await db!.pool.query("INSERT INTO profiles (user_id) VALUES ('default')");
    takeId = makeTakeId("rules-pg");
    await db!.pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd, status) VALUES ($1, 'default', 'HBAR down', 'testnet', 40, 'open')", [takeId]);
    for (const c of CONDITIONS) {
      await db!.pool.query("INSERT INTO kill_conditions (take_id, kind, params, enforcement) VALUES ($1, $2, $3::jsonb, 'offchain')", [takeId, c.kind, JSON.stringify(c)]);
    }
  });

  it("reads the take's conditions in order and marks the enforced ones on-chain with the module address", async () => {
    const store = createPgRuleStore(db!.pool);
    const before = await store.conditions(takeId);
    expect(before.map((c) => [c.condition.kind, c.enforcement, c.status])).toEqual([
      ["priceCross", "offchain", "active"],
      ["evidence", "offchain", "active"],
      ["timeAfter", "offchain", "active"],
    ]);
    await store.markOnchain(takeId, [
      { id: before[0]!.id, moduleAddress: MODULE },
      { id: before[2]!.id, moduleAddress: MODULE },
    ]);
    const after = await store.conditions(takeId);
    expect(after.map((c) => [c.enforcement, c.moduleAddress])).toEqual([["onchain", MODULE.toLowerCase()], ["offchain", undefined], ["onchain", MODULE.toLowerCase()]]);
    // the API's own view of the same rows
    const repo = createPgTakeRepo(db!.pool);
    expect((await repo.killConditions(takeId)).map((k) => [k.enforcement, k.moduleAddress])).toEqual([["onchain", MODULE.toLowerCase()], ["offchain", undefined], ["onchain", MODULE.toLowerCase()]]);
  });

  it("records the module with its proof references, replaces it on conflict, and lists open takes with a module", async () => {
    const store = createPgRuleStore(db!.pool);
    expect(await store.openModules()).toEqual([]);
    await store.upsertModule({ address: MODULE, takeId, codehash: `0x${"11".repeat(32)}`, templateId: "rule-module-clone-v1", halmosReportUri: "contracts/test/halmos/RuleModule.halmos.t.sol", halmosHash: `sha256:${"ab".repeat(32)}` });
    await store.upsertModule({ address: MODULE.toLowerCase(), takeId, codehash: `0x${"22".repeat(32)}`, templateId: "rule-module-clone-v1" });
    const row = await store.moduleOf(takeId);
    expect(row).toMatchObject({ address: MODULE.toLowerCase(), takeId, codehash: `0x${"22".repeat(32)}`, templateId: "rule-module-clone-v1" });
    expect(row?.halmosHash).toBeUndefined();
    expect(await store.openModules()).toEqual([{ takeId, address: MODULE.toLowerCase() }]);
    await db!.pool.query("UPDATE takes SET status = 'closed' WHERE id = $1", [takeId]);
    expect(await store.openModules()).toEqual([]);
  });

  it("marks only active on-chain conditions as triggered", async () => {
    const store = createPgRuleStore(db!.pool);
    await store.markTriggered(takeId);
    const rows = await store.conditions(takeId);
    expect(rows.map((c) => [c.enforcement, c.status])).toEqual([["onchain", "triggered"], ["offchain", "active"], ["onchain", "triggered"]]);
    const { rows: stamped } = await db!.pool.query("SELECT triggered_at FROM kill_conditions WHERE take_id = $1 AND status = 'triggered'", [takeId]);
    expect(stamped.every((r: { triggered_at: Date | null }) => r.triggered_at !== null)).toBe(true);
  });

  it("keeps the HSS schedule record of each module and drops a module once it is closed and its reserve is back (S4)", async () => {
    const store = createPgRuleStore(db!.pool);
    // the take is closed in the database (an earlier test), but the module's schedule record is not closed yet
    expect(await store.scheduleRows()).toEqual([{ takeId, address: MODULE.toLowerCase(), takeStatus: "closed", scheduleCount: 0, publishedCount: 0 }]);
    await store.recordSchedule(MODULE, { next: 1_800_000_900_000, scheduleAddress: "0x00000000000000000000000000000000005C4ED1", count: 2, publishedCount: 1, status: "pending", lastPokeAt: 1_800_000_000_000, checkedAt: 1_800_000_001_000 });
    expect(await store.scheduleRows()).toEqual([
      {
        takeId,
        address: MODULE.toLowerCase(),
        takeStatus: "closed",
        scheduleNext: 1_800_000_900_000,
        scheduleAddress: "0x00000000000000000000000000000000005c4ed1",
        scheduleCount: 2,
        publishedCount: 1,
        scheduleStatus: "pending",
        lastPokeAt: 1_800_000_000_000,
      },
    ]);
    // the next wake-up is rule_modules.schedule_next (PROPOSAL section 8)
    const { rows } = await db!.pool.query<{ schedule_next: Date }>("SELECT schedule_next FROM rule_modules WHERE address = $1", [MODULE.toLowerCase()]);
    expect(rows[0]!.schedule_next.getTime()).toBe(1_800_000_900_000);
    await store.recordSchedule(MODULE, { next: null, status: "closed" });
    expect(await store.scheduleRows()).toEqual([]);
    await store.recordSchedule(MODULE, {}); // an empty patch is a no-op
  });
});

describe("memory rule store", () => {
  it("behaves like the pg store for the installer", async () => {
    const store = createMemoryRuleStore({ t1: CONDITIONS });
    const rows = await store.conditions("t1");
    await store.markOnchain("t1", [{ id: rows[0]!.id, moduleAddress: MODULE }]);
    await store.markTriggered("t1");
    expect((await store.conditions("t1")).map((c) => [c.enforcement, c.status])).toEqual([["onchain", "triggered"], ["offchain", "active"], ["offchain", "active"]]);
    expect(await store.conditions("none")).toEqual([]);
  });

  it("keeps the schedule record like the pg store does", async () => {
    const store = createMemoryRuleStore({ t1: CONDITIONS });
    await store.upsertModule({ address: MODULE, takeId: "t1", codehash: `0x${"11".repeat(32)}`, templateId: "rule-module-v2" });
    expect(await store.scheduleRows()).toEqual([{ takeId: "t1", address: MODULE.toLowerCase(), takeStatus: "open", scheduleCount: 0, publishedCount: 0 }]);
    await store.recordSchedule(MODULE, { next: 5, count: 2, status: "pending", scheduleAddress: "0xABC" });
    expect(await store.scheduleRows()).toMatchObject([{ scheduleNext: 5, scheduleCount: 2, scheduleStatus: "pending", scheduleAddress: "0xabc" }]);
    await store.recordSchedule(MODULE, { next: null, status: "closed" });
    store.takeStatus.set("t1", "closed");
    expect(await store.scheduleRows()).toEqual([]);
  });
});
