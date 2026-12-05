import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createExecutor } from "../executor/index.js";
import { usdValueOf } from "../executor/pricing.js";
import { OPERATOR_ADDRESS, OPERATOR_ID, SAUCE_ID, TAKE_ID, USDC_ID, envFor, fakeAdapter, fakeMirror, fakeSender, fastClock, insertTake, mockHcs, ok, planOf, swapChanges, swapStep } from "../executor/testkit.js";
import { FIXTURE_ROUTER, fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import { createPolicyEngine } from "../policy/index.js";
import type { PolicyEngine } from "../shared/ports.js";
import type { PolicyContext, PolicyDecision, PolicyStage } from "../shared/schemas.js";
import { MacroError, createSkills, getMacro, listMacros, macroFromTake, parseDefinition, saveMacro, WRAP_STAKE_LP_MACRO, type MacroDefinition, type SkillsApi } from "./index.js";

const db = await createTestDb();
afterAll(() => db?.drop());

beforeEach(async () => {
  await db?.pool.query("TRUNCATE takes, skills CASCADE");
  await db?.pool.query("INSERT INTO users (id) VALUES ('tester'), ('other') ON CONFLICT DO NOTHING");
});

const roundTrip: MacroDefinition = parseDefinition({
  name: "swap there and back",
  parameters: [
    { name: "amount", type: "amount", min: "1000000", max: "100000000" },
    { name: "slippageBps", type: "bps", default: 50, max: 200 },
  ],
  steps: [
    { key: "buy", venue: "saucerswap_v1", action: "swap", assetIn: "USDC", assetOut: "SAUCE", amountIn: { $param: "amount" }, slippageBps: { $param: "slippageBps" }, usdShareBps: 5000, compensation: { action: "unwind", description: "swap back" } },
    { key: "sell", venue: "saucerswap_v1", action: "swap", dependsOn: ["buy"], assetIn: "SAUCE", assetOut: "USDC", amountIn: { $stepOut: "buy" }, usdShareBps: 5000 },
  ],
});

describe.skipIf(!db)("saving macros", () => {
  it("stores kind 'macro' with definition and codehash, publishes SKILL_SAVED once, and is idempotent", async () => {
    const hcs = mockHcs();
    const first = await saveMacro({ db: db!.pool, hcs }, { userId: "tester", definition: roundTrip });
    const again = await saveMacro({ db: db!.pool, hcs }, { userId: "tester", definition: roundTrip });
    expect(again.id).toBe(first.id);
    expect(first.id).toMatch(/^macro_[0-9a-f]{12}$/);
    const row = (await db!.pool.query("SELECT kind, codehash, definition, name, user_id, hcs_seq FROM skills WHERE id = $1", [first.id])).rows[0];
    expect(row).toMatchObject({ kind: "macro", codehash: first.codehash, name: "swap there and back", user_id: "tester" });
    expect(row.definition.steps).toHaveLength(2);
    const saved = hcs.published.filter((p) => p.envelope.type === "SKILL_SAVED");
    expect(saved).toHaveLength(1);
    expect(saved[0]!.envelope).toMatchObject({ hashes: { definition: first.codehash }, body: { kind: "macro", skillId: first.id, steps: ["saucerswap_v1:swap", "saucerswap_v1:swap"] } });
    expect(saved[0]!.envelope.takeId).toBeUndefined();
    expect(first.hcsSeq).toBe(1);
    expect(await listMacros(db!.pool, "tester")).toHaveLength(1);
    expect(await listMacros(db!.pool, "other")).toHaveLength(0);
    expect(await getMacro(db!.pool, "other", first.id)).toBeUndefined();
  });

  it("a failed publish does not lose the macro; saving again retries it", async () => {
    const hcs = mockHcs();
    const publish = hcs.publish.bind(hcs);
    let fail = true;
    hcs.publish = async (e, o) => {
      if (fail) throw new Error("hcs down");
      return publish(e, o);
    };
    const first = await saveMacro({ db: db!.pool, hcs }, { userId: "tester", definition: roundTrip });
    expect(first.hcsSeq).toBeUndefined();
    fail = false;
    const second = await saveMacro({ db: db!.pool, hcs }, { userId: "tester", definition: roundTrip });
    expect(second.hcsSeq).toBe(1);
  });

  it("refuses invalid definitions and detects a tampered row", async () => {
    await expect(saveMacro({ db: db!.pool }, { userId: "tester", definition: { name: "x", steps: [{ key: "a", venue: "hedera_core", action: "transfer", assetIn: "HBAR", amountIn: "1" }] } })).rejects.toBeInstanceOf(MacroError);
    const m = await saveMacro({ db: db!.pool }, { userId: "tester", definition: roundTrip });
    await db!.pool.query("UPDATE skills SET definition = jsonb_set(definition, '{steps,0,assetOut}', '\"HBAR\"') WHERE id = $1", [m.id]);
    await expect(getMacro(db!.pool, "tester", m.id)).rejects.toMatchObject({ code: "tampered" });
    expect(await listMacros(db!.pool, "tester")).toEqual([]);
  });

  it("the PROPOSAL example macro saves", async () => {
    const m = await saveMacro({ db: db!.pool }, { userId: "tester", definition: WRAP_STAKE_LP_MACRO });
    expect(m.definition.steps.map((s) => s.key)).toEqual(["wrap", "stake", "lp"]);
  });
});

describe.skipIf(!db)("saving a macro from a take", () => {
  const seed = async (statuses: Record<string, string>) => {
    await insertTake(db!.pool, TAKE_ID, "open");
    const plan = planOf([
      { ...swapStep({ id: "assoc" }), kind: "native", venue: "hedera_core", action: "associate", params: { tokenIds: ["0.0.5449"] }, compensation: { action: "none", description: "n", params: {} } },
      swapStep({ id: "s1", dependsOn: ["assoc"] }),
      swapStep({ id: "s2", assetIn: "SAUCE", assetOut: "USDC", amountIn: "5000000", dependsOn: ["s1"], usd: 5 }),
    ]);
    await db!.pool.query("UPDATE takes SET plan = $2::jsonb WHERE id = $1", [TAKE_ID, JSON.stringify(plan)]);
    for (const [step, status] of Object.entries(statuses)) {
      await db!.pool.query("INSERT INTO executions (take_id, step_id, idempotency_key, kind, status) VALUES ($1, $2, $3, $4, $5)", [TAKE_ID, step, `${TAKE_ID}:${step}`, step === "assoc" ? "native" : "evm", status]);
    }
    return plan;
  };

  it("builds a parameterized definition from settled executions and the stored plan", async () => {
    await seed({ assoc: "settled", s1: "settled", s2: "settled" });
    const def = await macroFromTake(db!.pool, { userId: "tester", takeId: TAKE_ID, name: "from take" });
    expect(def.steps.map((s) => [s.key, s.venue, s.action, s.dependsOn])).toEqual([
      ["step1", "saucerswap_v1", "swap", []],
      ["step2", "saucerswap_v1", "swap", ["step1"]],
    ]);
    expect(def.steps[0]).toMatchObject({ assetIn: "USDC", assetOut: "SAUCE", amountIn: { $param: "amount" }, slippageBps: { $param: "slippageBps" } });
    expect(def.steps[1]).toMatchObject({ assetIn: "SAUCE", assetOut: "USDC", amountIn: { $param: "amount", bps: 5000 } });
    expect(def.parameters[0]).toMatchObject({ name: "amount", type: "amount", max: "100000000" });
  });

  it("saves it with the source take and refuses a take that did not fully settle, or someone else's", async () => {
    await seed({ assoc: "settled", s1: "settled", s2: "failed" });
    const skills = createSkills({ db: db!.pool, executor: {} as never, network: "testnet", venues: [] });
    await expect(skills.save("tester", { takeId: TAKE_ID, name: "n" })).rejects.toMatchObject({ code: "no_source" });
    await expect(skills.save("other", { takeId: TAKE_ID, name: "n" })).rejects.toMatchObject({ code: "not_found" });
    await db!.pool.query("UPDATE executions SET status = 'settled' WHERE step_id = 's2'");
    const macro = await skills.save("tester", { takeId: TAKE_ID, name: "n" });
    expect(macro.sourceTakeId).toBe(TAKE_ID);
    const dry = await db!.pool.query("UPDATE executions SET status = 'simulated' WHERE step_id = 's2'");
    expect(dry.rowCount).toBe(1);
    await expect(skills.save("tester", { takeId: TAKE_ID, name: "n2" })).rejects.toMatchObject({ code: "no_source" });
    expect((await skills.save("tester", { takeId: TAKE_ID, name: "n2", includeSimulated: true })).name).toBe("n2");
  });
});

describe.skipIf(!db)("running macros through the executor and policy engine", () => {
  function world(over: { live?: boolean; policy?: PolicyEngine } = {}) {
    const clock = fastClock();
    const hcs = mockHcs();
    const sender = fakeSender();
    const adapter = fakeAdapter("saucerswap_v1", "evm");
    const prices = fakePrices(clock);
    const catalog = fixtureCatalog("testnet");
    const engine = createPolicyEngine({ network: "testnet", profile: testProfile(), prices, catalog, clock, allowedContracts: [FIXTURE_ROUTER], allowedRecipients: [OPERATOR_ADDRESS] });
    const compensated: string[] = [];
    const executor = createExecutor({
      env: envFor(over.live ?? true),
      network: "testnet",
      db: db!.pool,
      venues: [adapter],
      policy: over.policy ?? engine,
      hcs,
      mirror: fakeMirror(),
      sender,
      clock,
      prices,
      catalog,
      compensators: {
        unwind: async (c: { step: { id: string } }) => {
          compensated.push(c.step.id);
          return { ok: true };
        },
      },
    });
    sender.onEvm = (_tx, i) => ok(`${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, swapChanges({ asset: USDC_ID, amount: "10000000" }, { asset: SAUCE_ID, amount: "200000000" }));
    const skills: SkillsApi = createSkills({
      db: db!.pool,
      executor,
      network: "testnet",
      venues: [adapter],
      hcs,
      catalog,
      usdOf: (asset, amount) => usdValueOf({ prices, catalog, nowMs: () => clock.now() }, asset, BigInt(amount)),
    });
    return { skills, sender, hcs, adapter, compensated, clock, executor };
  }

  it("expands, opens a take, runs every step through the executor and publishes LEG_EXECUTED per step", async () => {
    const w = world();
    const macro = await w.skills.save("tester", { definition: roundTrip });
    const run = await w.skills.run("tester", macro.id, { params: { amount: "10000000" } });
    expect(run.report.steps.map((s) => s.status)).toEqual(["settled", "settled"]);
    expect(run.report.status).toBe("open");
    expect(w.sender.evm).toHaveLength(2);
    expect(run.plan.steps.map((s) => s.params.amountIn)).toEqual(["10000000", "9950000"]);
    expect(run.plan.steps.every((s) => s.idempotencyKey.startsWith(`${run.takeId}:${macro.id}:`))).toBe(true);
    const take = (await db!.pool.query("SELECT user_id, status, text FROM takes WHERE id = $1", [run.takeId])).rows[0];
    expect(take).toMatchObject({ user_id: "tester", status: "open", text: `Macro: ${macro.name}` });
    const legs = w.hcs.published.map((p) => p.envelope).filter((e) => e.type === "LEG_EXECUTED");
    expect(legs.map((e) => e.body.stepId)).toEqual(run.plan.steps.map((s) => s.id));
    expect(w.hcs.ofType("SKILL_SAVED")).toHaveLength(1);
  });

  it("is a dry-run without LIVE_TX and when dry:true is requested: nothing is sent", async () => {
    const offline = world({ live: false });
    const m1 = await offline.skills.save("tester", { definition: roundTrip });
    const r1 = await offline.skills.run("tester", m1.id, { params: { amount: "10000000" } });
    expect(r1.report.dryRun).toBe(true);
    expect(offline.sender.sends()).toBe(0);
    const live = world({ live: true });
    const r2 = await live.skills.run("tester", m1.id, { params: { amount: "10000000" }, dry: true });
    expect(r2.report.dryRun).toBe(true);
    expect(live.sender.sends()).toBe(0);
  });

  it("every invocation gets fresh idempotency keys; a retry with the same invocation id does not send again", async () => {
    const w = world();
    const macro = await w.skills.save("tester", { definition: roundTrip });
    const a = await w.skills.run("tester", macro.id, { params: { amount: "10000000" } });
    const b = await w.skills.run("tester", macro.id, { params: { amount: "10000000" } });
    expect(w.sender.evm).toHaveLength(4);
    expect(new Set([...a.plan.steps, ...b.plan.steps].map((s) => s.idempotencyKey)).size).toBe(4);
    const c = await w.skills.run("tester", macro.id, { params: { amount: "10000000" }, invocationId: "inv_retry1" });
    const d = await w.skills.run("tester", macro.id, { params: { amount: "10000000" }, invocationId: "inv_retry1", takeId: c.takeId });
    expect(d.plan.steps.map((s) => s.idempotencyKey)).toEqual(c.plan.steps.map((s) => s.idempotencyKey));
    expect(w.sender.evm).toHaveLength(6);
    const rows = (await db!.pool.query("SELECT count(*)::int AS n FROM executions")).rows[0].n;
    expect(rows).toBe(6);
  });

  it("macros never bypass policy: a deny at step 2 leaves step 1 executed, step 2 denied, and the saga compensates step 1", async () => {
    const seen: string[] = [];
    let secondStepPreTool = 0;
    const flaky: PolicyEngine = {
      async evaluate(stage: PolicyStage, ctx: PolicyContext): Promise<PolicyDecision> {
        seen.push(`${stage}:${ctx.action}:${String(ctx.params?.assetIn)}:${ctx.toolName ?? "-"}`);
        // the executor evaluates every step once in preflight and again when the step runs; deny step 2 (SAUCE in) the second time,
        // like a daily cap that step 1 just used up
        if (stage === "preTool" && ctx.params?.assetIn === "SAUCE" && ++secondStepPreTool === 2) {
          return { stage, outcome: "deny", reasons: [{ rule: "daily_cap", message: "daily cap reached", severity: "block" }] };
        }
        return { stage, outcome: "allow", reasons: [] };
      },
      recordSpend: async () => undefined,
    };
    const w = world({ policy: flaky });
    const macro = await w.skills.save("tester", { definition: roundTrip });
    const run = await w.skills.run("tester", macro.id, { params: { amount: "10000000" } });
    expect(w.sender.evm).toHaveLength(1);
    expect(run.report.steps.map((s) => s.status)).toEqual(["compensated", "failed"]);
    expect(run.report.steps[1]!.error).toMatch(/policy_denied\(preTool\): daily_cap/);
    expect(w.compensated).toEqual([run.plan.steps[0]!.id]);
    expect(run.report.status).toBe("rejected");
    expect((await db!.pool.query("SELECT status FROM takes WHERE id = $1", [run.takeId])).rows[0].status).toBe("rejected");
    // the policy saw every stage of every step, with the router tool name of the venue action
    for (const stage of ["preTool", "postNormalize", "postCore"]) expect(seen.filter((s) => s.startsWith(`${stage}:swap:USDC:saucerswap_swap_tool`)).length).toBeGreaterThanOrEqual(1);
    const partial = w.hcs.published.map((p) => p.envelope).find((e) => e.type === "LEG_EXECUTED" && e.body.status === "partial");
    expect(partial?.body).toMatchObject({ failedStep: run.plan.steps[1]!.id, compensated: [run.plan.steps[0]!.id] });
  });

  it("a policy that denies up front runs nothing at all", async () => {
    const deny: PolicyEngine = { evaluate: async (stage) => ({ stage, outcome: "deny", reasons: [{ rule: "kill_switch", message: "stop", severity: "block" }] }), recordSpend: async () => undefined };
    const w = world({ policy: deny });
    const macro = await w.skills.save("tester", { definition: roundTrip });
    const run = await w.skills.run("tester", macro.id, { params: { amount: "10000000" } });
    expect(w.sender.sends()).toBe(0);
    expect(run.report.steps.every((s) => s.status === "skipped")).toBe(true);
  });

  it("refuses out-of-bounds parameters, unknown macros and other users' macros and takes", async () => {
    const w = world();
    const macro = await w.skills.save("tester", { definition: roundTrip });
    await expect(w.skills.run("tester", macro.id, { params: { amount: "999999999999" } })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(w.skills.run("tester", "macro_000000000000", { params: {} })).rejects.toMatchObject({ code: "not_found" });
    await expect(w.skills.run("other", macro.id, { params: { amount: "10000000" } })).rejects.toMatchObject({ code: "not_found" });
    await insertTake(db!.pool, TAKE_ID, "armed");
    await expect(w.skills.run("tester", macro.id, { params: { amount: "10000000" }, takeId: `0x${"11".repeat(32)}` })).rejects.toMatchObject({ code: "not_found" });
    expect(w.sender.sends()).toBe(0);
  });
});

describe.skipIf(!db)("macro takes can be exited (legs with exit routes)", () => {
  const hold = parseDefinition({
    name: "buy and hold",
    parameters: [{ name: "amount", type: "amount", min: "1000000", max: "100000000" }],
    steps: [{ key: "buy", venue: "saucerswap_v1", action: "swap", assetIn: "USDC", assetOut: "SAUCE", amountIn: { $param: "amount" }, usdShareBps: 10_000, compensation: { action: "unwind", description: "swap back" } }],
  });

  function world(live: boolean) {
    const clock = fastClock();
    const sender = fakeSender();
    const adapter = fakeAdapter("saucerswap_v1", "evm");
    const prices = fakePrices(clock);
    const catalog = fixtureCatalog("testnet");
    const engine = createPolicyEngine({ network: "testnet", profile: testProfile(), prices, catalog, clock, allowedContracts: [FIXTURE_ROUTER], allowedRecipients: [OPERATOR_ADDRESS] });
    const executor = createExecutor({ env: envFor(live), network: "testnet", db: db!.pool, venues: [adapter], policy: engine, hcs: mockHcs(), mirror: fakeMirror(), sender, clock, prices, catalog });
    sender.onEvm = (_tx, i) => ok(`${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, swapChanges({ asset: USDC_ID, amount: "10000000" }, { asset: SAUCE_ID, amount: "200000000" }));
    const skills = createSkills({ db: db!.pool, executor, network: "testnet", venues: [adapter], catalog, usdOf: (asset, amount) => usdValueOf({ prices, catalog, nowMs: () => clock.now() }, asset, BigInt(amount)) });
    const legs = async (takeId: string) => (await db!.pool.query("SELECT id, asset, action, status, exit_route, step_ids FROM legs WHERE take_id = $1 ORDER BY id", [takeId])).rows;
    return { skills, executor, sender, adapter, legs };
  }

  it("a macro run records a leg for the position it opens, with the adapter's exit route, and exitTake unwinds it", async () => {
    const w = world(true);
    const macro = await w.skills.save("tester", { definition: hold });
    const run = await w.skills.run("tester", macro.id, { params: { amount: "10000000" } });
    expect(run.plan.steps[0]!.legId).toMatch(/^leg-buy-inv_/);
    const [leg] = await w.legs(run.takeId);
    expect(leg).toMatchObject({ id: run.plan.steps[0]!.legId, asset: "SAUCE", action: "swap", status: "open", step_ids: [run.plan.steps[0]!.id] });
    expect(leg.exit_route).toEqual({ venue: "saucerswap_v1", assets: ["SAUCE", "USDC"], maxSlippageBps: 100 });

    w.sender.onEvm = (_tx, i) => ok(`${OPERATOR_ID}@${1_800_000_100 + i}.000000001`, swapChanges({ asset: SAUCE_ID, amount: "200000000" }, { asset: USDC_ID, amount: "9900000" }));
    const exit = await w.executor.exitTake(run.takeId, "owner exit", "owner");
    expect(exit.status).toBe("closed");
    expect(exit.steps.map((s) => s.status)).toEqual(["settled"]);
    expect(w.sender.evm).toHaveLength(2);
    expect((await w.legs(run.takeId))[0]!.status).toBe("exited");
    expect((await db!.pool.query("SELECT status FROM takes WHERE id = $1", [run.takeId])).rows[0].status).toBe("closed");
  });

  it("dry-run: the legs are recorded and an exit simulates without sending", async () => {
    const w = world(false);
    const macro = await w.skills.save("tester", { definition: hold });
    const run = await w.skills.run("tester", macro.id, { params: { amount: "10000000" } });
    expect(run.report.dryRun).toBe(true);
    expect(await w.legs(run.takeId)).toHaveLength(1);
    const exit = await w.executor.exitTake(run.takeId, "owner exit", "owner");
    expect(exit.dryRun).toBe(true);
    expect(w.sender.sends()).toBe(0);
    // no committed exit route would have been reported as a failed step ("no committed exit route for this leg")
    expect(exit.steps.every((s) => s.error !== "no committed exit route for this leg")).toBe(true);
  });

  it("a macro that closes itself (buy then sell back to cash) opens no leg", async () => {
    const w = world(true);
    const macro = await w.skills.save("tester", { definition: roundTrip });
    const run = await w.skills.run("tester", macro.id, { params: { amount: "10000000" } });
    expect(await w.legs(run.takeId)).toEqual([]);
    expect(run.plan.steps.every((s) => s.legId === undefined)).toBe(true);
  });

  it("refuses the run, before anything executes, when a position has no exit route", async () => {
    const w = world(true);
    w.adapter.exitRoute = async () => {
      throw new Error("no pool");
    };
    const macro = await w.skills.save("tester", { definition: hold });
    await expect(w.skills.run("tester", macro.id, { params: { amount: "10000000" } })).rejects.toMatchObject({ code: "unavailable", message: expect.stringMatching(/no exit route for SAUCE/) });
    expect(w.sender.sends()).toBe(0);
  });
});
