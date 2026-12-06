import { afterAll, describe, expect, it } from "vitest";
import { createPgTakeRepo } from "../api/repo.pg.js";
import { sampleThesis } from "../api/testing.js";
import { createTestDb } from "../db/testing.js";
import { makeTakeId } from "../shared/ids.js";
import { defaultProfile } from "../shared/schemas.js";
import { templateSpec } from "./generate.js";
import { MorphSchema, type Morph } from "./schema.js";
import { createMemoryMorphStore, createPgMorphStore, type MorphStore } from "./store.js";

const db = await createTestDb();
afterAll(() => db?.drop());

function sample(takeId: string, revision = 1): Morph {
  const spec = templateSpec({
    take: { id: takeId, text: "long HBAR", amountUsd: 50, network: "testnet", status: "draft", thesis: sampleThesis, legs: [], killConditions: [] },
    profile: defaultProfile(),
    checkIntervalSec: 3_600,
  });
  return MorphSchema.parse({
    ...spec,
    v: 1,
    takeId,
    userId: "default",
    generator: "template",
    revision,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: `2026-03-01T00:0${revision}:00.000Z`,
    baseline: { at: "2026-03-01T00:00:00.000Z", prices: { HBAR: 0.05 } },
    state: { checkIntervalSec: 900 },
  });
}

async function contract(store: MorphStore, takeId: string) {
  expect(await store.get(takeId)).toBeUndefined();
  await store.put(sample(takeId));
  expect(await store.get(takeId)).toEqual(sample(takeId));
  await store.put(sample(takeId, 2));
  const again = await store.get(takeId);
  expect(again).toMatchObject({ revision: 2, updatedAt: "2026-03-01T00:02:00.000Z", createdAt: "2026-03-01T00:00:00.000Z", state: { checkIntervalSec: 900 } });
  await expect(store.put({ ...sample(takeId), actions: [] , blocks: [{ kind: "actions", ids: ["ghost"] }] } as Morph)).rejects.toThrow();
}

describe("memory morph store", () => {
  it("round-trips, replaces and validates", async () => {
    await contract(createMemoryMorphStore(), makeTakeId("morph-mem"));
  });
});

describe.skipIf(!db)("pg morph store (migration 037)", () => {
  it("round-trips, replaces, validates and cascades with the take", async () => {
    const repo = createPgTakeRepo(db!.pool);
    await repo.ensureUser("default");
    const takeId = makeTakeId("morph-pg");
    await repo.insertTake({ id: takeId, userId: "default", text: "long HBAR", network: "testnet", amountUsd: 50, intake: { questions: [], clarifications: [], approval: "none" } });
    const store = createPgMorphStore(db!.pool);
    await contract(store, takeId);
    await db!.pool.query("DELETE FROM takes WHERE id = $1", [takeId]);
    expect(await store.get(takeId)).toBeUndefined();
  });

  it("treats a row it cannot parse as absent (the service rebuilds it)", async () => {
    const repo = createPgTakeRepo(db!.pool);
    await repo.ensureUser("default");
    const takeId = makeTakeId("morph-pg-bad");
    await repo.insertTake({ id: takeId, userId: "default", text: "x", network: "testnet", amountUsd: 5, intake: { questions: [], clarifications: [], approval: "none" } });
    await db!.pool.query("INSERT INTO morphs (take_id, user_id, version, generator, spec) VALUES ($1, 'default', 1, 'llm', '{\"title\": 1}'::jsonb)", [takeId]);
    expect(await createPgMorphStore(db!.pool).get(takeId)).toBeUndefined();
  });
});
