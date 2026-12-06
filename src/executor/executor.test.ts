import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPolicyEngine } from "../policy/index.js";
import { FIXTURE_ROUTER, fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import type { PolicyContext, PolicyDecision, PolicyStage } from "../shared/schemas.js";
import type { PolicyEngine } from "../shared/ports.js";
import { createTestDb } from "../db/testing.js";
import { valueMicros } from "../leaderboard/score.js";
import { PlanGraphError } from "./dag.js";
import { createExecutor, type ExecutorDeps } from "./index.js";
import {
  OPERATOR_ADDRESS,
  OPERATOR_ID,
  SAUCE_ID,
  TAKE_ID,
  USDC_ID,
  catalog,
  envFor,
  fakeAdapter,
  fakeMirror,
  fakeSender,
  fastClock,
  insertTake,
  mockHcs,
  ok,
  planOf,
  swapChanges,
  swapStep,
} from "./testkit.js";
import { SendUncertainError } from "./sender.js";

const db = await createTestDb();
afterAll(() => db?.drop());

beforeEach(async () => {
  await db?.pool.query("TRUNCATE takes CASCADE");
  if (db) await insertTake(db.pool);
});

function build(live: boolean, over: Partial<ExecutorDeps> & { profile?: Record<string, unknown> } = {}) {
  const network = over.network ?? "testnet";
  const clock = fastClock();
  const mirror = fakeMirror();
  const sender = "sender" in over ? over.sender : fakeSender();
  const hcs = mockHcs();
  const adapter = fakeAdapter("saucerswap_v1", "evm");
  const prices = fakePrices(clock);
  const engine = createPolicyEngine({
    network,
    profile: testProfile(over.profile),
    prices,
    catalog: fixtureCatalog(network),
    clock,
    allowedContracts: [FIXTURE_ROUTER],
    allowedRecipients: [OPERATOR_ADDRESS],
  });
  const { profile: _p, ...rest } = over;
  const executor = createExecutor({
    env: envFor(live, network),
    network,
    db: db!.pool,
    venues: [adapter],
    policy: engine,
    hcs,
    mirror,
    sender,
    clock,
    prices,
    catalog: fixtureCatalog(network),
    ...rest,
  });
  return { executor, clock, mirror, sender: sender as ReturnType<typeof fakeSender>, hcs, adapter, engine, prices };
}

const spendUsdc = (n: string) => ({ asset: USDC_ID, amount: n });
const gainSauce = (n: string) => ({ asset: SAUCE_ID, amount: n });
const swapOk = (usdc = "10000000", sauce = "200000000") => (tx: unknown, i: number) => {
  void tx;
  return ok(`${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, swapChanges(spendUsdc(usdc), gainSauce(sauce)));
};
const rows = async () =>
  (await db!.pool.query<{ step_id: string; status: string; dry_run: boolean; tx_id: string | null; error: string | null }>("SELECT step_id, status, dry_run, tx_id, error FROM executions ORDER BY id")).rows;
const takeStatus = async () => (await db!.pool.query<{ status: string }>("SELECT status FROM takes WHERE id = $1", [TAKE_ID])).rows[0]!.status;

describe.skipIf(!db)("dry run", () => {
  it("simulates through the mirror node, sends nothing and writes simulated rows", async () => {
    const t = build(false);
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(t.sender.sends()).toBe(0);
    expect(t.mirror.calls).toHaveLength(1);
    expect(t.mirror.calls[0]).toMatchObject({ from: OPERATOR_ADDRESS, to: FIXTURE_ROUTER, estimate: true, value: 0n });
    expect(report.dryRun).toBe(true);
    expect(report.status).toBe("open");
    expect(report.steps[0]).toMatchObject({ status: "simulated", dryRun: true });
    expect(report.steps[0]?.amounts).toEqual({ "out:USDC": "10000000", "in:SAUCE": "9950000" });
    expect(await rows()).toEqual([expect.objectContaining({ step_id: "s1", status: "simulated", dry_run: true, tx_id: null })]);
    expect(await takeStatus()).toBe("armed");
    expect(t.hcs.published.map((p) => p.envelope.type)).toEqual(["PLAN", "LEG_EXECUTED", "TAKE_OPENED"]);
    expect(report.hcs.map((h) => h.type)).toEqual(["PLAN", "LEG_EXECUTED", "TAKE_OPENED"]);
  });

  it("stays a dry run without LIVE_TX even when dryRun:false is requested", async () => {
    const t = build(false);
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]), { dryRun: false });
    expect(report.dryRun).toBe(true);
    expect(t.sender.sends()).toBe(0);
  });

  it("stays a dry run with LIVE_TX when dryRun:true is requested, and publishes nothing to HCS", async () => {
    const t = build(true);
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]), { dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(t.sender.sends()).toBe(0);
    expect(t.hcs.published).toHaveLength(0);
  });

  it("a live run supersedes the simulated row", async () => {
    const t = build(false);
    await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    const live = build(true);
    live.sender.onEvm = swapOk();
    const report = await live.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(report.steps[0]?.status).toBe("settled");
    expect(live.sender.evm).toHaveLength(1);
    expect(await rows()).toEqual([expect.objectContaining({ status: "settled", dry_run: false })]);
  });
});

describe.skipIf(!db)("live execution", () => {
  it("sends once, accounts from the receipt, records spend and opens the take", async () => {
    const t = build(true);
    t.sender.onEvm = swapOk();
    await t.executor.upsertLegs(TAKE_ID, [
      { id: "leg-s1", venue: "saucerswap_v1", action: "swap", asset: "SAUCE", weight: 1, reason: "r", gainsIfRight: "g", stepIds: ["s1"], status: "planned" },
    ]);
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(report.status).toBe("open");
    expect(report.dryRun).toBe(false);
    expect(t.sender.evm).toHaveLength(1);
    expect(t.sender.evm[0]?.gas).toBe(120_000); // 100000 estimate x 1.2 buffer
    const step = report.steps[0]!;
    expect(step.status).toBe("settled");
    // amounts are the receipt's, not the quote's (the quote floor was 9950000 for a 1:1 USDC amount)
    expect(step.amounts).toEqual({ "in:SAUCE": "200000000", "out:USDC": "10000000" });
    expect(await takeStatus()).toBe("open");
    expect(await t.engine.remainingDailyUsd()).toBe(490);
    const status = await t.executor.status(TAKE_ID);
    expect(status.legs[0]).toMatchObject({ status: "open" });
    expect(status.legs[0]?.entryAmounts).toMatchObject({ "in:SAUCE": "200000000", costUsdMicros: "10000000" });
    expect(status.steps).toHaveLength(1);
  });

  it("marks to market with the oracle", async () => {
    const t = build(true);
    t.sender.onEvm = swapOk();
    await t.executor.upsertLegs(TAKE_ID, [
      { id: "leg-s1", venue: "saucerswap_v1", action: "swap", asset: "SAUCE", weight: 1, reason: "r", gainsIfRight: "g", stepIds: ["s1"], status: "planned" },
    ]);
    await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    // 200 SAUCE at the fixture price of $0.05 = $10 against a $10 cost
    expect((await t.executor.status(TAKE_ID)).pnlUsd).toBeCloseTo(0, 6);
    const up = build(true, { prices: fakePrices(fastClock(), { "SAUCE/USD": 0.06, "USDC/USD": 1, "HBAR/USD": 0.2 }), db: db!.pool });
    expect((await up.executor.status(TAKE_ID)).pnlUsd).toBeCloseTo(2, 6);
  });

  it("falls back to a venue quote when the oracle has no price", async () => {
    const t = build(true);
    t.sender.onEvm = swapOk();
    await t.executor.upsertLegs(TAKE_ID, [
      { id: "leg-s1", venue: "saucerswap_v1", action: "swap", asset: "SAUCE", weight: 1, reason: "r", gainsIfRight: "g", stepIds: ["s1"], status: "planned" },
    ]);
    await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    const blind = build(true, { prices: fakePrices(fastClock(), {}), db: db!.pool });
    // the fake adapter quotes 1:1, so 200,000,000 SAUCE units "are" 200 USDC
    expect((await blind.executor.status(TAKE_ID)).pnlUsd).toBeCloseTo(190, 6);
    expect(blind.adapter.quotes.at(-1)).toMatchObject({ assetIn: "SAUCE", assetOut: "USDC" });
  });

  it("rejects a plan for another take or network, and a closed take", async () => {
    const t = build(true);
    await expect(t.executor.executePlan(TAKE_ID, { ...planOf([swapStep({ id: "s1" })]), takeId: `0x${"cd".repeat(32)}` })).rejects.toThrow(/not/);
    await expect(t.executor.executePlan(TAKE_ID, { ...planOf([swapStep({ id: "s1" })]), network: "mainnet" })).rejects.toThrow(/bound to testnet/);
    await db!.pool.query("UPDATE takes SET status = 'closed' WHERE id = $1", [TAKE_ID]);
    await expect(t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]))).rejects.toThrow(/closed/);
  });
});

describe.skipIf(!db)("simulation gate", () => {
  it("a failed simulation aborts the step: nothing is sent", async () => {
    const t = build(true);
    t.mirror.simulate = () => ({ ok: false, error: "CONTRACT_REVERT_EXECUTED", detail: "STF" });
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(t.sender.sends()).toBe(0);
    expect(report.steps[0]).toMatchObject({ status: "failed" });
    expect(report.steps[0]?.error).toMatch(/simulation_failed: CONTRACT_REVERT_EXECUTED \(STF\)/);
    expect(report.status).toBe("rejected");
    expect(await takeStatus()).toBe("rejected");
  });

  it("live: a dependent step's revert right after its dependency settled is retried while the mirror node catches up", async () => {
    const t = build(true);
    t.sender.onEvm = swapOk();
    let simulations = 0;
    // s1 simulates fine; s2 reverts twice (the mirror node has not seen s1 yet), then passes
    t.mirror.simulate = () => ([1, 2].includes(simulations++) ? { ok: false, error: "CONTRACT_REVERT_EXECUTED" } : { ok: true, result: "0x", gasEstimate: 100_000n });
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" }), swapStep({ id: "s2", dependsOn: ["s1"] })]));
    expect(report.steps.map((s) => s.status)).toEqual(["settled", "settled"]);
    expect(t.mirror.calls).toHaveLength(4);
    expect(t.clock.sleeps.filter((ms) => ms === 2_000)).toHaveLength(2);
  });

  it("live: a revert that outlasts the mirror-lag window still fails the step", async () => {
    const late = build(true);
    late.sender.onEvm = swapOk();
    let n = 0;
    late.mirror.simulate = () => (n++ === 0 ? { ok: true, result: "0x", gasEstimate: 100_000n } : { ok: false, error: "CONTRACT_REVERT_EXECUTED" });
    const failed = await late.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" }), swapStep({ id: "s2", dependsOn: ["s1"] })]));
    expect(failed.steps[1]).toMatchObject({ status: "failed" });
    expect(late.sender.evm).toHaveLength(1);
  });

  it("dry run: a revert of a step that depends on an unsent step is recorded as unverified, not failed; the first step still gates", async () => {
    const plan = planOf([swapStep({ id: "s1" }), swapStep({ id: "s2", dependsOn: ["s1"] })]);
    const t = build(true, { dryRunDependentReverts: true });
    let simulations = 0;
    t.mirror.simulate = () => (simulations++ === 0 ? { ok: true, result: "0x", gasEstimate: 100_000n } : { ok: false, error: "CONTRACT_REVERT_EXECUTED" });
    const report = await t.executor.executePlan(TAKE_ID, plan, { dryRun: true });
    expect(report.steps.map((s) => s.status)).toEqual(["simulated", "simulated"]);
    expect(report.steps[1]?.receipt).toMatchObject({ simulated: false });
    expect(String((report.steps[1]?.receipt as { simulationUnverified?: string }).simulationUnverified)).toMatch(/depends on s1.*simulation_failed: CONTRACT_REVERT_EXECUTED/);
    expect(t.sender.sends()).toBe(0);

    // the independent first step is never excused, and without the option nothing is
    const t2 = build(true, { dryRunDependentReverts: true });
    t2.mirror.simulate = () => ({ ok: false, error: "CONTRACT_REVERT_EXECUTED" });
    const rejected = await t2.executor.executePlan(TAKE_ID, plan, { dryRun: true });
    expect(rejected.steps[0]).toMatchObject({ status: "failed" });

    const strict = build(true);
    let n = 0;
    strict.mirror.simulate = () => (n++ === 0 ? { ok: true, result: "0x", gasEstimate: 1n } : { ok: false, error: "CONTRACT_REVERT_EXECUTED" });
    const strictReport = await strict.executor.executePlan(TAKE_ID, plan, { dryRun: true });
    expect(strictReport.steps.map((s) => s.status)).toEqual(["compensated", "failed"]);
  });

  it("an unfunded sender is named as insufficient_balance: a dry run records it as unverified and goes on; a live run fails clearly", async () => {
    const funded = (over: Partial<Parameters<typeof swapStep>[0]> = {}) =>
      swapStep({ id: "s1", preconditions: [{ kind: "balanceAtLeast", description: "needs USDC", params: { asset: "USDC", amount: "10000000" } }], ...over });
    const plan = planOf([funded(), swapStep({ id: "s2", dependsOn: ["s1"] })]);
    const revert = { ok: false as const, error: "CONTRACT_REVERT_EXECUTED", detail: "Safe token transfer failed!" };

    const dry = build(true, { dryRunDependentReverts: true });
    dry.mirror.simulate = () => revert;
    dry.mirror.getTokenBalance = async () => 0n;
    const report = await dry.executor.executePlan(TAKE_ID, plan, { dryRun: true });
    expect(report.steps.map((s) => s.status)).toEqual(["simulated", "simulated"]);
    const note = String((report.steps[0]?.receipt as { simulationUnverified?: string }).simulationUnverified);
    expect(note).toMatch(/^insufficient_balance: .* holds 0 base units of USDC .*needs 10000000; fund it in USDC \(simulation_failed: CONTRACT_REVERT_EXECUTED/);
    expect(report.steps[0]?.receipt).toMatchObject({ simulated: false });
    expect(dry.sender.sends()).toBe(0);

    // funded: the revert is the step's own and still gates
    const fundedDry = build(true, { dryRunDependentReverts: true });
    fundedDry.mirror.simulate = () => revert;
    fundedDry.mirror.getTokenBalance = async () => 10_000_000n;
    expect((await fundedDry.executor.executePlan(TAKE_ID, plan, { dryRun: true })).steps[0]).toMatchObject({ status: "failed" });

    // live: never excused, but the error says what is missing
    const live = build(true);
    live.mirror.simulate = () => revert;
    live.mirror.getTokenBalance = async () => 5n;
    const failed = await live.executor.executePlan(TAKE_ID, planOf([funded()]));
    expect(failed.steps[0]?.status).toBe("failed");
    expect(failed.steps[0]?.error).toMatch(/^insufficient_balance: .* holds 5 base units of USDC/);
    expect(live.sender.sends()).toBe(0);
  });

  it("a mirror outage also aborts (fail closed), and the step can be retried because nothing was sent", async () => {
    const t = build(true);
    t.mirror.simulate = () => Promise.reject(new Error("mirror down"));
    const first = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(first.steps[0]?.error).toMatch(/simulation_error: mirror down/);
    expect(t.sender.sends()).toBe(0);
    t.mirror.simulate = () => ({ ok: true, result: "0x1", gasEstimate: 1n });
    t.sender.onEvm = swapOk();
    const second = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(second.steps[0]?.status).toBe("settled");
    expect(t.sender.evm).toHaveLength(1);
  });

  it("aborts when no funded sender account is configured (HIP-1217)", async () => {
    const env = envFor(true);
    env.HEDERA_TESTNET_OPERATOR_ID = undefined;
    const t = build(true, { env, sender: undefined });
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1" })]));
    expect(report.steps[0]?.status).toBe("skipped");
    expect(report.steps[0]?.error).toMatch(/no sender account configured/);
    expect(t.mirror.calls).toHaveLength(0);
  });

  it("the simulation sees the value in tinybars", async () => {
    const step = swapStep({ id: "s1", params: { tx: { target: FIXTURE_ROUTER, calldata: "0x12345678", value: "250000000" } } });
    // an unknown selector needs approval from the real policy, so an approving policy is used for this plumbing check
    const allow: PolicyEngine = { evaluate: async (stage) => ({ stage, outcome: "allow", reasons: [] }), recordSpend: async () => undefined };
    const x = build(false, { policy: allow });
    await x.executor.executePlan(TAKE_ID, planOf([step]));
    expect(x.mirror.calls[0]?.value).toBe(250_000_000n);
  });
});

describe.skipIf(!db)("idempotency", () => {
  it("running the same plan twice sends each step once", async () => {
    const t = build(true);
    t.sender.onEvm = swapOk();
    const plan = planOf([swapStep({ id: "s1" }), swapStep({ id: "s2", dependsOn: ["s1"] })]);
    const first = await t.executor.executePlan(TAKE_ID, plan);
    const second = await t.executor.executePlan(TAKE_ID, plan, { resume: true });
    expect(t.sender.evm).toHaveLength(2);
    expect(second.steps.map((s) => s.status)).toEqual(["settled", "settled"]);
    expect(second.steps.map((s) => s.txId)).toEqual(first.steps.map((s) => s.txId));
    expect(await rows()).toHaveLength(2);
  });

  it("concurrent executions of the same step send once (unique key + row lock + compare-and-set)", async () => {
    const t = build(true);
    t.sender.onEvm = swapOk();
    const plan = planOf([swapStep({ id: "s1" })]);
    await Promise.all([t.executor.executePlan(TAKE_ID, plan), t.executor.executePlan(TAKE_ID, plan), t.executor.executePlan(TAKE_ID, plan)]);
    expect(t.sender.evm).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
  });

  it("a step that failed on chain is final: a retry does not send again", async () => {
    const t = build(true);
    t.sender.onEvm = (_tx, i) => ({ txId: `${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, success: false, status: "CONTRACT_REVERT_EXECUTED", balanceChanges: [] });
    const plan = planOf([swapStep({ id: "s1" })]);
    const first = await t.executor.executePlan(TAKE_ID, plan);
    expect(first.steps[0]).toMatchObject({ status: "failed", error: "tx_failed: CONTRACT_REVERT_EXECUTED" });
    const second = await t.executor.executePlan(TAKE_ID, plan);
    expect(second.steps[0]?.status).toBe("failed");
    expect(t.sender.evm).toHaveLength(1);
  });

  it("an uncertain send is reconciled from the mirror node, never re-sent", async () => {
    const t = build(true);
    t.sender.onEvm = () => {
      throw new SendUncertainError("socket hang up", "x");
    };
    const plan = planOf([swapStep({ id: "s1" })]);
    const first = await t.executor.executePlan(TAKE_ID, plan);
    expect(first.steps[0]).toMatchObject({ status: "submitted" });
    expect(first.status).toBe("partial");
    const txId = first.steps[0]!.txId!;
    // not on the mirror yet and the id is fresh: still unresolved, still no second send
    const again = await t.executor.executePlan(TAKE_ID, plan);
    expect(again.steps[0]?.status).toBe("submitted");
    expect(t.sender.evm).toHaveLength(1);
    // the transaction turns up
    t.sender.onLookup = (id) => ok(id, swapChanges(spendUsdc("10000000"), gainSauce("200000000")));
    const resolved = await t.executor.executePlan(TAKE_ID, plan);
    expect(resolved.steps[0]).toMatchObject({ status: "settled", txId });
    expect(t.sender.evm).toHaveLength(1);
    expect(await t.engine.remainingDailyUsd()).toBe(490);
  });

  it("an expired transaction ID that never reached consensus is retried once with a new ID", async () => {
    const t = build(true);
    let n = 0;
    t.sender.onEvm = (_tx, i) => {
      if (++n === 1) throw new SendUncertainError("timeout", "x");
      return ok(`${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, swapChanges(spendUsdc("10000000"), gainSauce("200000000")));
    };
    const plan = planOf([swapStep({ id: "s1" })]);
    const first = await t.executor.executePlan(TAKE_ID, plan);
    expect(first.steps[0]?.status).toBe("submitted");
    t.clock.t += 600_000; // far beyond the 120 s validity window
    const second = await t.executor.executePlan(TAKE_ID, plan);
    expect(second.steps[0]?.status).toBe("settled");
    expect(t.sender.evm).toHaveLength(2);
    expect(t.sender.evm[1]?.transactionId).not.toBe(t.sender.evm[0]?.transactionId);
  });
});

describe.skipIf(!db)("plan order and policy gating", () => {
  it("runs steps in dependency order", async () => {
    const t = build(false);
    const plan = planOf([swapStep({ id: "c", dependsOn: ["b"] }), swapStep({ id: "b", dependsOn: ["a"] }), swapStep({ id: "a" })]);
    const report = await t.executor.executePlan(TAKE_ID, plan);
    expect((await rows()).map((r) => r.step_id)).toEqual(["a", "b", "c"]);
    expect(report.steps.map((s) => s.stepId)).toEqual(["a", "b", "c"]);
  });

  it("rejects cycles, unknown dependencies and duplicate keys before doing anything", async () => {
    const t = build(false);
    await expect(t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "a", dependsOn: ["b"] }), swapStep({ id: "b", dependsOn: ["a"] })]))).rejects.toThrow(PlanGraphError);
    await expect(t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "a", dependsOn: ["zzz"] })]))).rejects.toThrow(/unknown step/);
    await expect(t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "a" }), swapStep({ id: "b", idempotencyKey: `${TAKE_ID}:a` })]))).rejects.toThrow(/duplicate idempotency key/);
    expect(await rows()).toHaveLength(0);
  });

  it("a policy deny in preflight blocks the whole plan before any send", async () => {
    const t = build(true);
    const plan = planOf([swapStep({ id: "ok1" }), swapStep({ id: "big", usd: 900, amountIn: "900000000", dependsOn: ["ok1"] })]);
    const report = await t.executor.executePlan(TAKE_ID, plan);
    expect(t.sender.sends()).toBe(0);
    expect(report.status).toBe("rejected");
    expect(report.steps.map((s) => s.status)).toEqual(["skipped", "skipped"]);
    expect(report.steps[1]?.error).toMatch(/policy_denied\(postNormalize\).*per_tx_cap/);
    expect(await rows()).toHaveLength(0);
    expect(await takeStatus()).toBe("rejected");
  });

  it("an approval-sized step is not executed and leaves the take armed", async () => {
    const t = build(true);
    const report = await t.executor.executePlan(TAKE_ID, planOf([swapStep({ id: "s1", usd: 150, amountIn: "150000000" })]));
    expect(t.sender.sends()).toBe(0);
    expect(report.status).toBe("armed");
    expect(report.steps[0]?.error).toMatch(/needs_approval\(postCore\).*approval_required/);
    expect(await takeStatus()).toBe("armed");
  });

  it("a deny at execution time fails the step and compensates earlier ones", async () => {
    let calls = 0;
    const flaky: PolicyEngine = {
      async evaluate(stage: PolicyStage, ctx: PolicyContext): Promise<PolicyDecision> {
        // preflight evaluates 3 stages per step; deny the second step once the run proper starts
        // postCore runs twice per step in preflight (2 calls) and once per step in the run: deny the 4th, step s2 in the run
        if (stage === "postCore" && ctx.takeId && ++calls === 4) {
          return { stage, outcome: "deny", reasons: [{ rule: "kill_switch", message: "stop", severity: "block" }] };
        }
        return { stage, outcome: "allow", reasons: [] };
      },
      recordSpend: async () => undefined,
    };
    const t = build(true, { policy: flaky });
    t.sender.onEvm = swapOk();
    const plan = planOf([swapStep({ id: "s1" }), swapStep({ id: "s2", dependsOn: ["s1"] })]);
    const report = await t.executor.executePlan(TAKE_ID, plan);
    expect(report.steps[0]?.status).toBe("compensated");
    expect(report.steps[1]?.status).toBe("failed");
    expect(report.steps[1]?.error).toMatch(/policy_denied\(postCore\): kill_switch/);
  });
});

describe.skipIf(!db)("sagas", () => {
  const compensatorCalls: string[] = [];
  const recording = (failOn: string[] = []) => async (c: { step: { id: string } }) => {
    compensatorCalls.push(c.step.id);
    return failOn.includes(c.step.id) ? { ok: false, detail: "boom" } : { ok: true };
  };
  beforeEach(() => {
    compensatorCalls.length = 0;
  });

  function failingAt(k: number) {
    let n = 0;
    return (_tx: unknown, i: number) => {
      n += 1;
      if (n === k) return { txId: `${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, success: false, status: "CONTRACT_REVERT_EXECUTED", balanceChanges: [] };
      return ok(`${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, swapChanges(spendUsdc("10000000"), gainSauce("200000000")));
    };
  }
  const chain = (n: number, comp: (i: number) => "unwind" | "keepAsCash" | "none" | "custom" = () => "unwind") =>
    Array.from({ length: n }, (_, i) =>
      swapStep({
        id: `s${i + 1}`,
        dependsOn: i === 0 ? [] : [`s${i}`],
        compensation: { action: comp(i), description: "c", params: {} },
      }),
    );

  it("failure at step k runs the compensations of k-1..1 in reverse and records the partial state", async () => {
    const compensators = { unwind: recording() };
    const t = build(true, { compensators });
    t.sender.onEvm = failingAt(4);
    const report = await t.executor.executePlan(TAKE_ID, planOf(chain(4)));
    expect(compensatorCalls).toEqual(["s3", "s2", "s1"]);
    expect(report.steps.map((s) => s.status)).toEqual(["compensated", "compensated", "compensated", "failed"]);
    expect(report.status).toBe("rejected");
    expect(await takeStatus()).toBe("rejected");
    const partial = t.hcs.published.map((p) => p.envelope).filter((e) => e.type === "LEG_EXECUTED" && e.body.status === "partial");
    expect(partial).toHaveLength(1);
    expect(partial[0]?.body).toMatchObject({ failedStep: "s4", compensated: ["s3", "s2", "s1"], keptAsCash: [] });
  });

  it("failure at step 1 has nothing to compensate; later steps are skipped, never sent", async () => {
    const t = build(true, { compensators: { unwind: recording() } });
    t.sender.onEvm = failingAt(1);
    const report = await t.executor.executePlan(TAKE_ID, planOf(chain(3)));
    expect(compensatorCalls).toEqual([]);
    expect(report.steps.map((s) => s.status)).toEqual(["failed", "skipped", "skipped"]);
    expect(t.sender.evm).toHaveLength(1);
  });

  it("steps declared keepAsCash stay settled and the take is marked partial", async () => {
    const t = build(true, { compensators: { unwind: recording() } });
    t.sender.onEvm = failingAt(3);
    const report = await t.executor.executePlan(TAKE_ID, planOf(chain(3, (i) => (i === 1 ? "keepAsCash" : "unwind"))));
    expect(compensatorCalls).toEqual(["s1"]);
    expect(report.steps.map((s) => s.status)).toEqual(["compensated", "settled", "failed"]);
    expect(report.status).toBe("partial");
    expect(await takeStatus()).toBe("partial");
    const partial = t.hcs.published.map((p) => p.envelope).find((e) => e.type === "LEG_EXECUTED" && e.body.status === "partial");
    expect(partial?.body).toMatchObject({ keptAsCash: ["s2"], compensated: ["s1"] });
  });

  it("a compensation that fails leaves the step settled, continues with the others and marks the take partial", async () => {
    const t = build(true, { compensators: { unwind: recording(["s2"]) } });
    t.sender.onEvm = failingAt(3);
    const report = await t.executor.executePlan(TAKE_ID, planOf(chain(3)));
    expect(compensatorCalls).toEqual(["s2", "s1"]);
    expect(report.steps.map((s) => s.status)).toEqual(["compensated", "settled", "failed"]);
    expect(report.status).toBe("partial");
    const partial = t.hcs.published.map((p) => p.envelope).find((e) => e.type === "LEG_EXECUTED" && e.body.status === "partial");
    expect(partial?.body).toMatchObject({ compensationFailed: ["s2"] });
  });

  it("steps with compensation none never count as a partial position", async () => {
    const t = build(true);
    t.sender.onEvm = failingAt(2);
    const report = await t.executor.executePlan(TAKE_ID, planOf(chain(2, () => "none")));
    expect(report.steps.map((s) => s.status)).toEqual(["settled", "failed"]);
    expect(report.status).toBe("rejected");
  });

  it("default unwind swaps what a settled step acquired back to USDC through the venue", async () => {
    const t = build(true);
    let i = 0;
    t.sender.onEvm = (_tx, n) => {
      i += 1;
      const id = `${OPERATOR_ID}@${1_800_000_000 + n}.000000001`;
      if (i === 1) return ok(id, swapChanges(spendUsdc("10000000"), gainSauce("200000000")));
      if (i === 2) return { txId: id, success: false, status: "CONTRACT_REVERT_EXECUTED", balanceChanges: [] };
      return ok(id, swapChanges(gainSauce("200000000"), { asset: USDC_ID, amount: "9900000" }));
    };
    const report = await t.executor.executePlan(TAKE_ID, planOf(chain(2)));
    expect(t.sender.evm).toHaveLength(3);
    expect(report.steps.map((s) => s.status)).toEqual(["compensated", "failed"]);
    const unwind = t.adapter.quotes.at(-1)!;
    expect(unwind).toMatchObject({ assetIn: "SAUCE", assetOut: "USDC", amountIn: "200000000" });
    expect((await rows()).map((r) => r.step_id)).toEqual(["s1", "s2", "s1:comp:SAUCE"]);
  });

  it("dry-run sagas plan the compensations without sending", async () => {
    const t = build(false, { compensators: { unwind: recording() } });
    t.mirror.simulate = () => (t.mirror.calls.length >= 3 ? { ok: false, error: "REVERT" } : { ok: true, result: "0x1", gasEstimate: 1n });
    const report = await t.executor.executePlan(TAKE_ID, planOf(chain(3)));
    expect(report.dryRun).toBe(true);
    expect(compensatorCalls).toEqual(["s2", "s1"]);
    expect(t.sender.sends()).toBe(0);
    expect(report.steps.map((s) => s.status)).toEqual(["compensated", "compensated", "failed"]);
  });

  it("an abort signal stops the plan and compensates", async () => {
    const t = build(true, { compensators: { unwind: recording() } });
    t.sender.onEvm = swapOk();
    const ctl = new AbortController();
    const origin = t.sender.onEvm;
    t.sender.onEvm = (tx, i) => {
      ctl.abort();
      return origin(tx, i);
    };
    const report = await t.executor.executePlan(TAKE_ID, planOf(chain(3)), { signal: ctl.signal });
    expect(t.sender.evm).toHaveLength(1);
    expect(compensatorCalls).toEqual(["s1"]);
    expect(report.steps.map((s) => s.status)).toEqual(["compensated", "skipped", "skipped"]);
  });
});

describe.skipIf(!db)("native steps and HIP-551 batching", () => {
  const native = (id: string, action: string, params: Record<string, unknown>, dependsOn: string[] = []) => ({
    ...swapStep({ id }),
    kind: "native" as const,
    venue: "hedera_core" as const,
    action,
    params: params as never,
    dependsOn,
    usdValue: undefined,
    compensation: { action: "none" as const, description: "n/a", params: {} },
  });
  const steps = () => [
    native("assoc1", "associate", { tokenIds: [USDC_ID] }),
    native("assoc2", "associate", { tokenIds: [SAUCE_ID] }),
    native("msg", "submitMessage", { topicId: "0.0.9000", message: "hello" }),
  ];

  it("groups independent native steps into one atomic batch when the sender supports it", async () => {
    const t = build(true, { sender: fakeSender({ batch: true }) });
    const report = await t.executor.executePlan(TAKE_ID, planOf(steps()));
    expect(t.sender.batches).toHaveLength(1);
    expect(t.sender.batches[0]?.actions.map((a) => a.kind)).toEqual(["associate", "associate", "submitMessage"]);
    expect(t.sender.native).toHaveLength(0);
    expect(report.steps.every((s) => s.status === "settled")).toBe(true);
    const txIds = new Set(report.steps.map((s) => s.txId));
    expect(txIds.size).toBe(1);
  });

  it("falls back to sequential sends without BatchTransaction support", async () => {
    const t = build(true, { sender: fakeSender() });
    const report = await t.executor.executePlan(TAKE_ID, planOf(steps()));
    expect(t.sender.batches).toHaveLength(0);
    expect(t.sender.native.map((n) => n.action.kind)).toEqual(["associate", "associate", "submitMessage"]);
    expect(report.steps.every((s) => s.status === "settled")).toBe(true);
  });

  it("dependent native steps are not batched together", async () => {
    const t = build(true, { sender: fakeSender({ batch: true }) });
    const plan = planOf([native("a", "associate", { tokenIds: [USDC_ID] }), native("b", "submitMessage", { topicId: "0.0.9000", message: "x" }, ["a"])]);
    await t.executor.executePlan(TAKE_ID, plan);
    expect(t.sender.batches).toHaveLength(0);
    expect(t.sender.native).toHaveLength(2);
  });

  it("a rerun of a batched plan sends nothing", async () => {
    const t = build(true, { sender: fakeSender({ batch: true }) });
    await t.executor.executePlan(TAKE_ID, planOf(steps()));
    await t.executor.executePlan(TAKE_ID, planOf(steps()), { resume: true });
    expect(t.sender.batches).toHaveLength(1);
  });

  it("a batch that fails is atomic: every step fails and nothing is compensated", async () => {
    const t = build(true, { sender: fakeSender({ batch: true }) });
    t.sender.sendNativeBatch = async (_a, o) => ({ txId: o.transactionId, success: false, status: "INNER_TRANSACTION_FAILED", balanceChanges: [] });
    const report = await t.executor.executePlan(TAKE_ID, planOf(steps()));
    expect(report.steps.map((s) => s.status)).toEqual(["failed", "failed", "failed"]);
    expect(report.status).toBe("rejected");
  });

  it("native transfers are policy-checked against the recipient allowlist", async () => {
    const t = build(true, { sender: fakeSender() });
    const plan = planOf([native("pay", "transfer", { to: "0.0.99", amount: "100" })]);
    const report = await t.executor.executePlan(TAKE_ID, plan);
    expect(t.sender.sends()).toBe(0);
    expect(report.steps[0]?.error).toMatch(/recipient_not_allowed/);
  });
});

describe.skipIf(!db)("async intents", () => {
  // SODAX exists on mainnet only (PROPOSAL section 11), so these run against a mainnet-bound executor and policy.
  const intentStep = (id = "i1") => ({ ...swapStep({ id, venue: "sodax" as const, kind: "asyncIntent" as const }), params: { assetIn: "USDC", assetOut: "SAUCE", amountIn: "10000000", slippageBps: 50, needsQuote: true } });
  const mainnetPlan = (steps: ReturnType<typeof swapStep>[]) => planOf(steps, 100, "mainnet");
  function intentTest(states: { state: "pending" | "settled" | "failed"; txHashes?: string[]; detail?: string }[], over: Partial<ExecutorDeps> = {}) {
    const adapter = fakeAdapter("sodax", "asyncIntent", ["mainnet"]);
    adapter.states = states;
    const t = build(true, { network: "mainnet", venues: [adapter, fakeAdapter("saucerswap_v1", "evm")], poll: { intervalMs: 100, maxIntervalMs: 400, timeoutMs: 5_000 }, ...over });
    return { ...t, adapter };
  }

  it("submits once, polls with backoff and settles", async () => {
    const t = intentTest([{ state: "pending" }, { state: "pending" }, { state: "pending" }, { state: "settled", txHashes: ["0xabc"] }]);
    const report = await t.executor.executePlan(TAKE_ID, mainnetPlan([intentStep()]));
    expect(t.adapter.submitted).toHaveLength(1);
    expect(t.adapter.submitted[0]?.params).toMatchObject({ idempotencyKey: `${TAKE_ID}:i1` });
    expect(t.adapter.statusCalls).toBe(4);
    expect(t.clock.sleeps).toEqual([100, 200, 400]);
    expect(report.steps[0]).toMatchObject({ status: "settled", txId: "0xabc" });
    expect(report.steps[0]?.receipt).toMatchObject({ amountsSource: "quote", intentId: "intent-1" });
    expect(t.sender.sends()).toBe(0);
  });

  it("a failed intent fails the step", async () => {
    const t = intentTest([{ state: "pending" }, { state: "failed", detail: "solver timeout" }]);
    const report = await t.executor.executePlan(TAKE_ID, mainnetPlan([intentStep()]));
    expect(report.steps[0]).toMatchObject({ status: "failed", error: "intent_failed: solver timeout" });
  });

  it("a timeout leaves the step submitted (never compensated) and a rerun resumes polling without resubmitting", async () => {
    const t = intentTest([{ state: "pending" }]);
    const plan = mainnetPlan([swapStep({ id: "pre" }), { ...intentStep(), dependsOn: ["pre"] }]);
    t.sender.onEvm = swapOk();
    const first = await t.executor.executePlan(TAKE_ID, plan);
    expect(first.steps.map((s) => s.status)).toEqual(["settled", "submitted"]);
    expect(first.status).toBe("partial");
    expect(first.steps[1]?.error).toMatch(/intent_pending/);
    const submits = t.adapter.submitted.length;
    t.adapter.states = [{ state: "settled", txHashes: ["0xdone"] }];
    t.adapter.statusCalls = 0;
    const second = await t.executor.executePlan(TAKE_ID, plan, { resume: true });
    expect(t.adapter.submitted).toHaveLength(submits);
    expect(second.steps.map((s) => s.status)).toEqual(["settled", "settled"]);
    expect(second.status).toBe("open");
  });

  it("dry run neither submits nor polls", async () => {
    const adapter = fakeAdapter("sodax", "asyncIntent", ["mainnet"]);
    const t = build(false, { network: "mainnet", venues: [adapter] });
    const report = await t.executor.executePlan(TAKE_ID, mainnetPlan([intentStep()]));
    expect(adapter.submitted).toHaveLength(0);
    expect(adapter.statusCalls).toBe(0);
    expect(report.steps[0]?.status).toBe("simulated");
  });
});

describe.skipIf(!db)("exitTake", () => {
  const route = { venue: "saucerswap_v1" as const, assets: ["SAUCE", "USDC"], maxSlippageBps: 100 };
  const leg = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    venue: "saucerswap_v1" as const,
    action: "swap",
    asset: "SAUCE",
    weight: 0.5,
    reason: "r",
    gainsIfRight: "g",
    stepIds: [],
    status: "open" as const,
    exitRoute: route,
    entryAmounts: { "in:SAUCE": "200000000", "out:USDC": "10000000", costUsdMicros: "10000000" },
    ...over,
  });
  const seed = async (t: ReturnType<typeof build>, legs = [leg("l1"), leg("l2")]) => {
    await db!.pool.query("UPDATE takes SET status = 'open' WHERE id = $1", [TAKE_ID]);
    await t.executor.upsertLegs(TAKE_ID, legs);
  };
  const exitOk = (_tx: unknown, i: number) => ok(`${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, swapChanges(gainSauce("200000000"), { asset: USDC_ID, amount: "9900000" }));

  it("unwinds every open leg through its committed route with an oracle minOut, closes the take and publishes EXIT", async () => {
    const t = build(true);
    t.sender.onEvm = exitOk;
    await seed(t);
    const report = await t.executor.exitTake(TAKE_ID, "kill condition priceCross", "rule");
    expect(report.status).toBe("closed");
    expect(t.sender.evm).toHaveLength(2);
    expect(report.steps.map((s) => s.status)).toEqual(["settled", "settled"]);
    // 200 SAUCE x $0.05 = $10 -> 10 USDC, minus maxSlippageBps (1%) = 9.9 USDC, not the 1:1 venue quote's floor
    expect(t.adapter.built[0]?.quote?.minAmountOut).toBe("9900000");
    expect(t.adapter.built[0]?.quote).toMatchObject({ assetIn: "SAUCE", assetOut: "USDC", amountIn: "200000000" });
    expect(await takeStatus()).toBe("closed");
    const status = await t.executor.status(TAKE_ID);
    expect(status.legs.map((l) => l.status)).toEqual(["exited", "exited"]);
    expect(status.pnlUsd).toBeCloseTo(-0.2, 6); // proceeds 9.9 x 2 - cost 10 x 2
    const exits = t.hcs.published.map((p) => p.envelope).filter((e) => e.type === "EXIT");
    expect(exits).toHaveLength(1);
    expect(exits[0]?.body).toMatchObject({ reason: "kill condition priceCross", source: "rule", status: "closed" });
    expect((exits[0]?.refs?.txs ?? []).length).toBe(2);
  });

  it("carries the summed receipt amounts in the EXIT and TRIM envelopes so the leaderboard can price the proceeds (N11)", async () => {
    const t = build(true);
    t.sender.onEvm = exitOk;
    await seed(t);
    await t.executor.trimTake(TAKE_ID, 50, "trim", "req-amt");
    const trim = t.hcs.ofType("TRIM")[0]!;
    // two legs, 9.9 USDC received per unwind send (the mock sender returns the same changes for each)
    expect(trim.body.amounts).toEqual({ "in:USDC": "19800000", "out:SAUCE": "400000000" });
    expect(valueMicros(trim.body.amounts, "in", { decimals: { USDC: 6, SAUCE: 6 }, stable: ["USDC"] })).toBe(19_800_000n);
  });

  it("the EXIT envelope of a full unwind carries the summed in:/out: amounts the leaderboard prices as proceeds (N11)", async () => {
    const t = build(true);
    t.sender.onEvm = exitOk;
    await seed(t);
    await t.executor.exitTake(TAKE_ID, "kill", "rule");
    const exit = t.hcs.ofType("EXIT")[0]!;
    expect(exit.body.amounts).toEqual({ "in:USDC": "19800000", "out:SAUCE": "400000000" });
    expect(valueMicros(exit.body.amounts, "in", { decimals: { USDC: 6, SAUCE: 6 }, stable: ["USDC"] })).toBe(19_800_000n);
  });

  it("is idempotent per take: a second call sends and publishes nothing", async () => {
    const t = build(true);
    t.sender.onEvm = exitOk;
    await seed(t);
    await t.executor.exitTake(TAKE_ID, "first", "owner");
    const sends = t.sender.sends();
    const published = t.hcs.published.length;
    const again = await t.executor.exitTake(TAKE_ID, "second", "owner");
    expect(again.status).toBe("closed");
    expect(t.sender.sends()).toBe(sends);
    expect(t.hcs.published).toHaveLength(published);
  });

  it("concurrent exits send each leg once", async () => {
    const t = build(true);
    t.sender.onEvm = exitOk;
    await seed(t);
    await Promise.all([t.executor.exitTake(TAKE_ID, "a", "agent"), t.executor.exitTake(TAKE_ID, "b", "agent")]);
    expect(t.sender.evm).toHaveLength(2);
  });

  it("a leg that cannot exit leaves the take partial; a retry only re-attempts that leg", async () => {
    const t = build(true);
    t.sender.onEvm = exitOk;
    await seed(t);
    t.mirror.simulate = (req) => (t.mirror.calls.length === 2 ? { ok: false, error: "INSUFFICIENT_LIQUIDITY" } : { ok: true, result: "0x1", gasEstimate: 1n });
    const first = await t.executor.exitTake(TAKE_ID, "kill", "rule");
    expect(first.status).toBe("partial");
    expect(first.steps.map((s) => s.status)).toEqual(["settled", "failed"]);
    expect(await takeStatus()).toBe("partial");
    t.mirror.simulate = () => ({ ok: true, result: "0x1", gasEstimate: 1n });
    const second = await t.executor.exitTake(TAKE_ID, "retry", "rule");
    expect(second.status).toBe("closed");
    expect(t.sender.evm).toHaveLength(2); // l1 once, l2 once: the settled leg was not sent again
  });

  it("an exit that failed on chain is retried under a fresh key", async () => {
    const t = build(true);
    let n = 0;
    t.sender.onEvm = (tx, i) =>
      ++n === 1 ? { txId: `${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, success: false, status: "CONTRACT_REVERT_EXECUTED", balanceChanges: [] } : exitOk(tx, i);
    await seed(t, [leg("l1")]);
    const first = await t.executor.exitTake(TAKE_ID, "kill", "agent");
    expect(first.status).toBe("partial");
    const second = await t.executor.exitTake(TAKE_ID, "retry", "agent");
    expect(second.status).toBe("closed");
    expect(t.sender.evm).toHaveLength(2);
    expect((await rows()).map((r) => r.step_id)).toEqual(["exit:l1", "exit:l1:r1"]);
  });

  it("fails a leg without a committed exit route instead of guessing", async () => {
    const t = build(true);
    await seed(t, [leg("l1", { exitRoute: undefined })]);
    const report = await t.executor.exitTake(TAKE_ID, "kill", "rule");
    expect(report.steps[0]).toMatchObject({ status: "failed", error: "no committed exit route for this leg" });
    expect(report.status).toBe("partial");
    expect(t.sender.sends()).toBe(0);
  });

  it("exits are exempt from spend caps (a huge position still unwinds) and use the owner actor for owner exits", async () => {
    const t = build(true, { profile: { caps: { perTxUsd: 1, perDayUsd: 1, perTakeUsd: 1 } } });
    t.sender.onEvm = exitOk;
    await seed(t, [leg("l1")]);
    expect((await t.executor.exitTake(TAKE_ID, "kill", "agent")).status).toBe("closed");
  });

  it("stops a banned asset from being bought but lets it be sold", async () => {
    const t = build(true, { profile: { bannedAssets: ["SAUCE"] } });
    t.sender.onEvm = exitOk;
    await seed(t, [leg("l1")]);
    expect((await t.executor.exitTake(TAKE_ID, "kill", "agent")).status).toBe("closed");
  });

  it("dry-run exit simulates and changes nothing", async () => {
    const t = build(false);
    await seed(t, [leg("l1")]);
    const report = await t.executor.exitTake(TAKE_ID, "drill", "owner");
    expect(report.dryRun).toBe(true);
    expect(report.steps[0]?.status).toBe("simulated");
    expect(t.sender.sends()).toBe(0);
    expect(await takeStatus()).toBe("open");
    expect((await t.executor.status(TAKE_ID)).legs[0]?.status).toBe("open");
  });

  it("closes a take that holds nothing", async () => {
    const t = build(true);
    await seed(t, []);
    expect((await t.executor.exitTake(TAKE_ID, "done", "owner")).status).toBe("closed");
    expect(await takeStatus()).toBe("closed");
  });

  it("unknown take", async () => {
    const t = build(true);
    await expect(t.executor.exitTake(`0x${"ee".repeat(32)}`, "x", "owner")).rejects.toThrow(/not found/);
  });
});

describe.skipIf(!db)("trimTake", () => {
  it("unwinds a percentage of every open leg, keeps the rest, and is idempotent per request", async () => {
    const t = build(true);
    t.sender.onEvm = (_tx, i) => ok(`${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, swapChanges(gainSauce("50000000"), { asset: USDC_ID, amount: "2475000" }));
    await db!.pool.query("UPDATE takes SET status = 'open' WHERE id = $1", [TAKE_ID]);
    await t.executor.upsertLegs(TAKE_ID, [
      {
        id: "l1",
        venue: "saucerswap_v1",
        action: "swap",
        asset: "SAUCE",
        weight: 1,
        reason: "r",
        gainsIfRight: "g",
        stepIds: [],
        status: "open",
        exitRoute: { venue: "saucerswap_v1", assets: ["SAUCE", "USDC"], maxSlippageBps: 100 },
        entryAmounts: { "in:SAUCE": "200000000", costUsdMicros: "10000000" },
      },
    ]);
    const report = await t.executor.trimTake(TAKE_ID, 25, "conviction low", "req-1");
    expect(report.status).toBe("open");
    expect(t.adapter.quotes[0]).toMatchObject({ amountIn: "50000000" });
    const leg = (await t.executor.status(TAKE_ID)).legs[0]!;
    expect(leg.status).toBe("open");
    expect(leg.entryAmounts).toMatchObject({ "in:SAUCE": "150000000", costUsdMicros: "7500000" });
    expect(t.hcs.ofType("TRIM")).toHaveLength(1);
    await t.executor.trimTake(TAKE_ID, 25, "conviction low", "req-1");
    expect(t.sender.evm).toHaveLength(1);
    await expect(async () => t.executor.trimTake(TAKE_ID, 0, "x", "r")).rejects.toThrow(RangeError);
  });

  it("publishes the conviction evidence in the TRIM and EXIT envelopes (body + hashes.graph)", async () => {
    const t = build(true);
    t.sender.onEvm = (_tx, i) => ok(`${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, swapChanges(gainSauce("50000000"), { asset: USDC_ID, amount: "2475000" }));
    await db!.pool.query("UPDATE takes SET status = 'open' WHERE id = $1", [TAKE_ID]);
    await t.executor.upsertLegs(TAKE_ID, [
      {
        id: "l1",
        venue: "saucerswap_v1",
        action: "swap",
        asset: "SAUCE",
        weight: 1,
        reason: "r",
        gainsIfRight: "g",
        stepIds: [],
        status: "open",
        exitRoute: { venue: "saucerswap_v1", assets: ["SAUCE", "USDC"], maxSlippageBps: 100 },
        entryAmounts: { "in:SAUCE": "200000000", costUsdMicros: "10000000" },
      },
    ]);
    const graphHash = `sha256:${"ab".repeat(32)}` as const;
    const meta = { conviction: 0.31, tauTrim: 0.4, tauExit: 0.2, findingIds: ["f1", "f2"], graphHash };
    await t.executor.trimTake(TAKE_ID, 25, "conviction low", "req-9", meta);
    const trim = t.hcs.ofType("TRIM")[0]!;
    expect(trim.hashes?.graph).toBe(graphHash);
    expect(trim.body).toMatchObject({ pct: 25, conviction: 0.31, tauTrim: 0.4, findingIds: ["f1", "f2"], requestId: "req-9", source: "agent" });
    await t.executor.exitTake(TAKE_ID, "conviction collapsed", "agent", { ...meta, conviction: 0.1 });
    const exit = t.hcs.ofType("EXIT")[0]!;
    expect(exit.hashes?.graph).toBe(graphHash);
    expect(exit.body).toMatchObject({ source: "agent", conviction: 0.1, tauExit: 0.2 });
  });
});
