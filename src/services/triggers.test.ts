import { describe, expect, it } from "vitest";
import { createMemoryTakeRepo } from "../api/repo.memory.js";
import { createFakeExecutor, createFakeGraphEvents, sampleThesis, samplePlan } from "../api/testing.js";
import { createManualClock } from "../lib/clock.js";
import { makeTakeId } from "../shared/ids.js";
import { defaultProfile } from "../shared/schemas.js";
import { createManualPriceSource } from "./prices.js";
import { startEntryTriggers, type TriggerStore } from "./triggers.js";

const NOW = 1_800_000_000_000;

function setup(options: { autonomy?: "ask" | "threshold" | "auto"; amountUsd?: number; expiresAt?: string } = {}) {
  const clock = createManualClock(NOW);
  const repo = createMemoryTakeRepo({ now: () => new Date(clock.now()) });
  repo.autonomy.set("u", options.autonomy ?? "auto");
  const executor = createFakeExecutor();
  const events = createFakeGraphEvents();
  const prices = createManualPriceSource(clock);
  const claimed = new Set<string>();
  const store: TriggerStore = {
    listArmed: async () => (await repo.listTakes("u", { status: "armed", limit: 50 })).map((t) => t.id),
    claim: async (key) => (claimed.has(key) ? false : (claimed.add(key), true)),
  };
  const id = makeTakeId(`trigger-${Math.random()}`);
  const triggers = startEntryTriggers({ repo, store, prices, executor, events, getProfile: async () => defaultProfile("u"), liveTx: false, clock, intervalMs: 3_600_000 });
  const arm = async () => {
    await repo.insertTake({
      id,
      userId: "u",
      text: "buy HBAR below 5 cents",
      network: "testnet",
      amountUsd: options.amountUsd ?? 50,
      status: "armed",
      intake: { questions: [], clarifications: [], approval: "none", condition: { pair: "HBAR/USD", op: "<", level: 0.05, ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}) } },
    });
    await repo.saveCompiled(id, { thesis: sampleThesis, thesisHash: "sha256:x", killConditions: sampleThesis.killConditions, legs: samplePlan({ takeId: id, thesis: sampleThesis, profile: defaultProfile("u"), riskDial: 1, network: "testnet", amountUsd: 50 } as never).legs, plan: samplePlan({ takeId: id, thesis: sampleThesis, profile: defaultProfile("u"), riskDial: 1, network: "testnet", amountUsd: 50 } as never).plan });
  };
  return { clock, repo, executor, events, prices, triggers, id, arm };
}

describe("entry triggers", () => {
  it("waits while the condition is false, stale or unpriced", async () => {
    const t = setup();
    await t.arm();
    expect(await t.triggers.tickOnce()).toEqual({ [t.id]: "stale" }); // no price yet
    t.prices.set("HBAR/USD", 0.06);
    expect(await t.triggers.tickOnce()).toEqual({ [t.id]: "waiting" });
    t.clock.advance?.(10 * 60_000);
    expect(await t.triggers.tickOnce()).toEqual({ [t.id]: "stale" });
    expect(t.executor.executed).toHaveLength(0);
    await t.triggers.stop();
  });

  it("executes the plan once when the price crosses, as a dry run without LIVE_TX", async () => {
    const t = setup();
    await t.arm();
    t.prices.set("HBAR/USD", 0.049);
    expect(await t.triggers.tickOnce()).toEqual({ [t.id]: "executed" });
    expect(t.executor.executed).toEqual([{ takeId: t.id, dryRun: true }]);
    expect((await t.repo.getTake(t.id))?.status).toBe("open");
    expect((await t.repo.getTake(t.id))?.intake.condition).toBeUndefined();
    expect(await t.triggers.tickOnce()).toEqual({}); // no longer armed
    expect(t.executor.executed).toHaveLength(1);
    await t.triggers.stop();
  });

  it("an over-threshold or ask-level take is parked for owner approval instead of executing", async () => {
    const big = setup({ amountUsd: 500, autonomy: "threshold" });
    await big.arm();
    big.prices.set("HBAR/USD", 0.04);
    expect(await big.triggers.tickOnce()).toEqual({ [big.id]: "awaiting_approval" });
    const take = await big.repo.getTake(big.id);
    expect(take).toMatchObject({ status: "draft", intake: { approval: "awaiting_approval" } });
    expect(big.executor.executed).toHaveLength(0);
    await big.triggers.stop();
  });

  it("expires an armed take whose window has passed", async () => {
    const t = setup({ expiresAt: new Date(NOW - 1_000).toISOString() });
    await t.arm();
    t.prices.set("HBAR/USD", 0.04);
    expect(await t.triggers.tickOnce()).toEqual({ [t.id]: "expired" });
    expect((await t.repo.getTake(t.id))?.status).toBe("expired");
    expect(t.executor.executed).toHaveLength(0);
    await t.triggers.stop();
  });
});
