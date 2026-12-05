import { afterAll, describe, expect, it } from "vitest";
import { createPgTakeRepo } from "../../api/repo.pg.js";
import { sampleThesis, samplePlan } from "../../api/testing.js";
import { createTestDb } from "../../db/testing.js";
import { createMockHcsPublisher } from "../../hcs/mock.js";
import { createManualClock } from "../../lib/clock.js";
import { hashJson } from "../../lib/hash.js";
import { createMockLlm } from "../../llm/index.js";
import { makeTakeId } from "../../shared/ids.js";
import { defaultProfile } from "../../shared/schemas.js";
import { loadGraphState, persistGraphOps } from "../evidence/index.js";
import { createPgFadeStore, createSkeptic, recordReviewGraph, runReview } from "./index.js";

const db = await createTestDb();
afterAll(() => db?.drop());

describe.skipIf(!db)("Skeptic persistence (local Postgres)", () => {
  const clock = createManualClock(1_800_000_000_000);
  const high = { kind: "wrong_sign_leg", severity: "high", legId: "leg1", detail: "leg1 loses if HBAR rises" };

  async function seedTake() {
    const repo = createPgTakeRepo(db!.pool);
    await repo.ensureUser("default");
    const id = makeTakeId();
    await repo.insertTake({ id, userId: "default", text: "long HBAR", network: "testnet", amountUsd: 50, intake: { questions: [], clarifications: [], approval: "none" } });
    const basket = samplePlan({ takeId: id as never, thesis: sampleThesis, profile: defaultProfile(), riskDial: 1, network: "testnet", amountUsd: 50 });
    await repo.saveCompiled(id, { thesis: sampleThesis, thesisHash: hashJson(sampleThesis), killConditions: sampleThesis.killConditions, legs: basket.legs, plan: basket.plan });
    return { repo, id, basket };
  }

  async function review(id: string, basket: ReturnType<typeof samplePlan>, objections: unknown[]) {
    const llm = createMockLlm({ objects: [{ objections }, { responses: objections.map((_, index) => ({ index, stance: "rebut", rationale: "no" })) }, { objections }] });
    return runReview(
      { take: { id, text: "long HBAR", amountUsd: 50, network: "testnet" }, thesis: sampleThesis, plan: basket.plan, legs: basket.legs, profile: defaultProfile() },
      { llm, clock },
      async () => undefined,
    );
  }

  it("the review and the owner's confirmation survive a repo round trip", async () => {
    const { repo, id, basket } = await seedTake();
    const run = await review(id, basket, [{ kind: "sizing", severity: "medium", detail: "large" }]);
    await repo.setIntake(id, { questions: [], clarifications: [], approval: "none", skeptic: { review: run.review, confirmedAt: "2026-01-01T00:00:00.000Z", fadeId: "fade_x" } });
    const stored = (await repo.getTake(id))!.intake.skeptic!;
    expect(stored.review).toEqual(run.review);
    expect(stored).toMatchObject({ confirmedAt: "2026-01-01T00:00:00.000Z", fadeId: "fade_x" });
  });

  it("writes findings / dead_ends to the evidence graph once, linked to the goal", async () => {
    const { id, basket } = await seedTake();
    await persistGraphOps(db!.pool, id, [{ op: "add", node: { id: "g1", type: "goal", content: "long HBAR" } }]);
    const run = await review(id, basket, [high]);
    await recordReviewGraph({ db: db!.pool }, id, run.review);
    await recordReviewGraph({ db: db!.pool }, id, run.review);
    const nodes = Object.values((await loadGraphState(db!.pool, id)).nodes).filter((n) => n.type === "finding");
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ id: "f1", status: "active", parents: ["g1"], meta: { polarity: -1, strength: 0.8 }, source: { type: "model", label: "skeptic" } });
  });

  it("fade store: one row per take, envelope location recorded, listed open", async () => {
    const { id, basket } = await seedTake();
    const hcs = createMockHcsPublisher();
    const store = createPgFadeStore(db!.pool);
    const skeptic = createSkeptic({ llm: createMockLlm(), db: db!.pool, hcs, fade: true, fadeStore: store, topicId: "0.0.8123", identity: "agent-7", clock });
    const run = await review(id, basket, [high]);
    const take = { id, text: "long HBAR", amountUsd: 50, network: "testnet" as const };
    const first = await skeptic.afterReview({ userId: "default", take, run });
    const second = await skeptic.afterReview({ userId: "default", take, run });
    expect(first.fadeId).toBeDefined();
    expect(second.fadeId).toBe(first.fadeId);
    const fade = (await store.get(id))!;
    expect(fade).toMatchObject({ id: first.fadeId, status: "open", direction: "short", identity: "agent-7", amountUsd: 50 });
    expect(fade.hcs).toMatchObject({ topicId: "0.0.8123", dryRun: true });
    expect(fade.exposures[0]!.sign).toBe(-1);
    expect((await store.list({ status: "open" })).map((f) => f.takeId)).toContain(id);
    expect(hcs.ofType("SKEPTIC_REVIEW")).toHaveLength(1);
    // the graph step ran too
    expect(Object.values((await loadGraphState(db!.pool, id)).nodes).some((n) => n.type === "finding")).toBe(true);
  });
});
