// N7 end to end on Postgres: the executor hands a needs_approval step to the approval service, the saga pauses, and resumes when the
// (mocked) mirror node reports the schedule executed. The schedule is the execution: the step is never sent from the executor.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createExecutor } from "../executor/index.js";
import {
  OPERATOR_ADDRESS,
  OPERATOR_ID,
  SAUCE_ID,
  TAKE_ID,
  USDC_ID,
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
} from "../executor/testkit.js";
import type { MirrorSchedule } from "../lib/mirror.js";
import { FIXTURE_ROUTER, fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import { createPolicyEngine } from "../policy/index.js";
import type { PolicyEngine } from "../shared/ports.js";
import type { PlanStep } from "../shared/schemas.js";
import { createApprovalResumer } from "./saga.js";
import { createApprovalService } from "./service.js";
import { createPgApprovalStore } from "./store.js";
import type { ScheduleSubmitter } from "./schedule.js";

const db = await createTestDb();
afterAll(() => db?.drop());

beforeEach(async () => {
  await db?.pool.query("TRUNCATE takes CASCADE");
  if (db) await insertTake(db.pool);
});

const OWNER = "0.0.2002";
const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const noComp = { action: "none" as const, description: "kept", params: {} };

/** s0 (small) -> s1 (150 USD: needs approval) -> s2 (small). */
const steps = (): PlanStep[] => [
  swapStep({ id: "s0", compensation: noComp }),
  swapStep({ id: "s1", usd: 150, amountIn: "150000000", dependsOn: ["s0"], compensation: noComp }),
  swapStep({ id: "s2", dependsOn: ["s1"], compensation: noComp }),
];

/** The engine, except that every unwind step (monitor phase) answers needs_approval at postNormalize: a policy that wants the owner's signature on exits. */
function exitNeedsOwner(engine: PolicyEngine): PolicyEngine {
  return {
    recordSpend: (r) => engine.recordSpend(r),
    evaluate: async (stage, ctx) =>
      stage === "postNormalize" && ctx.phase === "monitor"
        ? { stage, outcome: "needs_approval", reasons: [{ rule: "owner_signature", message: "exits need the owner's signature", severity: "warn" }] }
        : engine.evaluate(stage, ctx),
  };
}

function build(live: boolean, opts: { owner?: string | undefined; exitNeedsOwner?: boolean } = { owner: OWNER }) {
  const clock = fastClock();
  const hcs = mockHcs();
  const sender = fakeSender();
  sender.onEvm = (_tx, i) => ok(`${OPERATOR_ID}@${1_800_000_000 + i}.000000001`, swapChanges({ asset: USDC_ID, amount: "10000000" }, { asset: SAUCE_ID, amount: "200000000" }));
  const chain = new Map<string, MirrorSchedule>();
  const created: string[] = [];
  const submitter: ScheduleSubmitter = {
    async create() {
      const scheduleId = `0.0.${7000 + created.length + 1}`;
      created.push(scheduleId);
      chain.set(scheduleId, { schedule_id: scheduleId, executed_timestamp: null, deleted: false });
      return { scheduleId, transactionId: `${OPERATOR_ID}@1.1` };
    },
    async delete(id) {
      chain.set(id, { schedule_id: id, deleted: true });
      return { transactionId: `${OPERATOR_ID}@2.2` };
    },
  };
  const env = envFor(live);
  const approvals = createApprovalService({
    env,
    network: "testnet",
    store: createPgApprovalStore(db!.pool),
    hcs,
    clock,
    submitter,
    schedules: { get: async (id) => chain.get(id) },
    ownerOf: async () => opts.owner,
    logger: silent,
  });
  const prices = fakePrices(clock);
  const engine = createPolicyEngine({
    network: "testnet",
    profile: testProfile(),
    prices,
    catalog: fixtureCatalog("testnet"),
    clock,
    allowedContracts: [FIXTURE_ROUTER],
    allowedRecipients: [OPERATOR_ADDRESS],
  });
  const executor = createExecutor({
    env,
    network: "testnet",
    db: db!.pool,
    venues: [fakeAdapter("saucerswap_v1", "evm")],
    policy: opts.exitNeedsOwner ? exitNeedsOwner(engine) : engine,
    hcs,
    mirror: fakeMirror(),
    sender,
    clock,
    prices,
    catalog: fixtureCatalog("testnet"),
    approvals: approvals.forExecutor(),
  });
  approvals.setResumer(createApprovalResumer({ executor, logger: silent }));
  return { executor, approvals, sender, hcs, clock, chain, created };
}

const q = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await db!.pool.query(sql, params)).rows as T[];
const takeStatus = async () => (await q<{ status: string }>("SELECT status FROM takes WHERE id = $1", [TAKE_ID]))[0]!.status;
const ledger = async () => q<{ step_id: string; status: string; tx_id: string | null; dry_run: boolean }>("SELECT step_id, status, tx_id, dry_run FROM executions ORDER BY id");
const executeAt = (a: ReturnType<typeof build>, at: string) => a.chain.set(at, { schedule_id: at, executed_timestamp: "1800000100.000000001", deleted: false });

describe.skipIf(!db)("executor + approvals", () => {
  it("dry run: the step is simulated, a pending approval is stored, nothing is scheduled or sent", async () => {
    const t = build(false);
    const report = await t.executor.executePlan(TAKE_ID, planOf(steps()));
    expect(report.status).toBe("armed");
    expect(report.steps.map((s) => s.status)).toEqual(["simulated", "simulated", "simulated"]);
    expect(report.steps[1]!.receipt).toMatchObject({ awaitingApproval: true, dryRun: true });
    expect(t.sender.sends()).toBe(0);
    expect(t.created).toHaveLength(0);
    const rows = await q<{ status: string; dry_run: boolean; schedule_id: string | null; step_id: string }>("SELECT status, dry_run, schedule_id, step_id FROM approvals");
    expect(rows).toEqual([{ status: "pending", dry_run: true, schedule_id: null, step_id: "s1" }]);
    expect(t.hcs.published.map((p) => p.envelope.type)).toEqual(["PLAN", "LEG_EXECUTED", "APPROVAL_REQUESTED", "LEG_EXECUTED", "LEG_EXECUTED"]);
    expect(await takeStatus()).toBe("armed");
    // a second dry run finds the same approval
    await t.executor.executePlan(TAKE_ID, planOf(steps()));
    expect(await q("SELECT 1 FROM approvals")).toHaveLength(1);
  });

  it("live: pauses at the approval step, resumes when the schedule executed, never sends the approved step", async () => {
    const t = build(true);
    const paused = await t.executor.executePlan(TAKE_ID, planOf(steps()));
    expect(paused.status).toBe("partial"); // s0 settled, s1 waits for the owner
    expect(paused.steps.map((s) => s.status)).toEqual(["settled", "submitted", "skipped"]);
    expect(paused.steps[1]!.error).toMatch(/^approval_pending: apr_/);
    expect(t.sender.evm).toHaveLength(1); // only s0
    expect(t.created).toEqual(["0.0.7001"]);
    const [approval] = await q<{ id: string; status: string; schedule_id: string; dry_run: boolean; inner_tx_hash: string }>("SELECT * FROM approvals");
    expect(approval).toMatchObject({ status: "pending", schedule_id: "0.0.7001", dry_run: false });
    expect(await takeStatus()).toBe("partial");
    expect(t.hcs.ofType("APPROVAL_REQUESTED")).toHaveLength(1);

    // running the plan again while the owner has not signed changes nothing
    const again = await t.executor.executePlan(TAKE_ID, planOf(steps()), { resume: true });
    expect(again.steps.map((s) => s.status)).toEqual(["settled", "submitted", "skipped"]);
    expect(t.sender.evm).toHaveLength(1);
    expect(t.created).toHaveLength(1);
    expect(await t.approvals.sync()).toMatchObject({ checked: 1, executed: 0, resumed: 0 });

    // the owner signs in HashPack: the mirror node reports the schedule executed
    executeAt(t, "0.0.7001");
    expect(await t.approvals.sync()).toMatchObject({ checked: 1, executed: 1, resumed: 1, errors: 0 });
    expect(t.sender.evm).toHaveLength(2); // s0 and s2; s1 was the schedule
    expect(t.sender.evm.every((e) => e.tx.target === FIXTURE_ROUTER)).toBe(true);
    expect(await ledger()).toEqual([
      expect.objectContaining({ step_id: "s0", status: "settled" }),
      expect.objectContaining({ step_id: "s1", status: "settled", tx_id: null }),
      expect.objectContaining({ step_id: "s2", status: "settled" }),
    ]);
    const [row] = await q<{ receipt: Record<string, unknown> }>("SELECT receipt FROM executions WHERE step_id = 's1'");
    expect(row!.receipt).toMatchObject({ scheduled: true, scheduleId: "0.0.7001", executedTimestamp: "1800000100.000000001", amountsSource: "approval" });
    expect(await takeStatus()).toBe("open");
    expect(t.hcs.ofType("APPROVAL_RESOLVED")).toHaveLength(1);
    expect(t.hcs.ofType("TAKE_OPENED")).toHaveLength(1);
    const [done] = await q<{ status: string; resumed_at: Date | null }>("SELECT status, resumed_at FROM approvals");
    expect(done).toMatchObject({ status: "executed" });
    expect(done!.resumed_at).not.toBeNull();

    // no double execution: nothing runs again however often the plan or the sync is repeated
    await t.executor.executePlan(TAKE_ID, planOf(steps()), { resume: true });
    expect(await t.approvals.sync()).toMatchObject({ resumed: 0 });
    expect(t.sender.evm).toHaveLength(2);
    expect(t.created).toHaveLength(1);
  });

  it("a lone approval step leaves the take armed", async () => {
    const t = build(true);
    const report = await t.executor.executePlan(TAKE_ID, planOf([steps()[1]!].map((s) => ({ ...s, dependsOn: [] }))));
    expect(report.status).toBe("armed");
    expect(await takeStatus()).toBe("armed");
    expect(t.sender.sends()).toBe(0);
  });

  it("not signed before expiry: the step fails without a transaction, earlier steps stay, a retry asks again", async () => {
    const t = build(true);
    await t.executor.executePlan(TAKE_ID, planOf(steps()));
    t.clock.t += 86_400_001;
    expect(await t.approvals.sync()).toMatchObject({ expired: 1, resumed: 1 });
    expect(t.sender.evm).toHaveLength(1);
    const rows = await ledger();
    expect(rows[1]).toMatchObject({ step_id: "s1", status: "failed", tx_id: null });
    expect(await takeStatus()).toBe("rejected"); // the usual saga outcome of a failed step (s0 has no compensation to hold)
    const [a] = await q<{ status: string }>("SELECT status FROM approvals");
    expect(a!.status).toBe("expired");

    // a deliberate retry creates a fresh approval for the step
    const retry = await t.executor.executePlan(TAKE_ID, planOf(steps()), { resume: true });
    expect(retry.steps[1]!.status).toBe("submitted");
    expect(t.created).toEqual(["0.0.7001", "0.0.7002"]);
    expect(await q("SELECT 1 FROM approvals")).toHaveLength(2);
  });

  it("rejected by the owner: ScheduleDelete, the step fails and the saga stops", async () => {
    const t = build(true);
    await t.executor.executePlan(TAKE_ID, planOf(steps()));
    const [a] = await q<{ id: string }>("SELECT id FROM approvals");
    const out = await t.approvals.reject(a!.id);
    expect(out).toMatchObject({ submitted: true, record: { status: "rejected" } });
    await t.approvals.sync();
    expect(await ledger()).toEqual([
      expect.objectContaining({ step_id: "s0", status: "settled" }),
      expect.objectContaining({ step_id: "s1", status: "failed" }),
    ]);
    expect(t.sender.evm).toHaveLength(1);
  });

  describe("owner-approved conviction decisions (S6 x N7)", () => {
    const leg = {
      id: "l1",
      venue: "saucerswap_v1" as const,
      action: "swap",
      asset: "SAUCE",
      weight: 0.5,
      reason: "r",
      gainsIfRight: "g",
      exitRoute: { venue: "saucerswap_v1" as const, assets: ["SAUCE", "USDC"], maxSlippageBps: 100 },
      stepIds: [],
      status: "open" as const,
      entryAmounts: { "out:SAUCE": "200000000", costUsdMicros: "10000000" },
    };
    const meta = (ownerApproved: boolean) => ({ conviction: 0.1, findingIds: [], graphHash: `sha256:${"0".repeat(64)}`, ...(ownerApproved ? { ownerApproved: { decisionId: "dec_1" } } : {}) });
    const seed = async (t: ReturnType<typeof build>) => {
      await db!.pool.query("UPDATE takes SET status = 'open' WHERE id = $1", [TAKE_ID]);
      await t.executor.upsertLegs(TAKE_ID, [leg]);
    };

    it("without the owner's approval a policy needs_approval still blocks an agent exit (nothing is requested)", async () => {
      const t = build(true, { owner: OWNER, exitNeedsOwner: true });
      await seed(t);
      const report = await t.executor.exitTake(TAKE_ID, "conviction exit", "agent", meta(false));
      expect(report.steps[0]).toMatchObject({ status: "failed" });
      expect(report.steps[0]!.error).toMatch(/^needs_approval\(/);
      expect(await q("SELECT 1 FROM approvals")).toHaveLength(0);
      expect(t.sender.sends()).toBe(0);
    });

    it("an owner-approved exit becomes an approval (source decision), is never sent, and the saga closes the take when the schedule executed", async () => {
      const t = build(true, { owner: OWNER, exitNeedsOwner: true });
      await seed(t);
      const waiting = await t.executor.exitTake(TAKE_ID, "conviction exit", "agent", meta(true));
      expect(waiting.status).toBe("partial");
      expect(waiting.steps[0]).toMatchObject({ status: "submitted" });
      expect(waiting.steps[0]!.receipt).toMatchObject({ awaitingApproval: true });
      expect(t.sender.sends()).toBe(0);
      const [row] = await q<{ status: string; payload: Record<string, unknown> }>("SELECT status, payload FROM approvals");
      expect(row).toMatchObject({ status: "pending", payload: { source: "decision", decisionId: "dec_1", decision: { action: "exit", pct: 100, reason: "conviction exit" } } });

      // the owner signs: the saga runs the exit again, which settles the step from the approval and books the leg
      executeAt(t, "0.0.7001");
      expect(await t.approvals.sync()).toMatchObject({ executed: 1, resumed: 1, errors: 0 });
      expect(t.sender.sends()).toBe(0); // the schedule was the execution
      expect(await takeStatus()).toBe("closed");
      expect((await q<{ status: string }>("SELECT status FROM legs WHERE take_id = $1", [TAKE_ID]))[0]!.status).toBe("exited");
    });

    it("an owner-approved trim is resumed with its request id", async () => {
      const t = build(true, { owner: OWNER, exitNeedsOwner: true });
      await seed(t);
      const waiting = await t.executor.trimTake(TAKE_ID, 25, "conviction trim", "req-1", meta(true));
      expect(waiting.steps[0]).toMatchObject({ status: "submitted" });
      const [row] = await q<{ payload: { decision: unknown } }>("SELECT payload FROM approvals");
      expect(row!.payload.decision).toEqual({ action: "trim", pct: 25, reason: "conviction trim", requestId: "req-1" });
      executeAt(t, "0.0.7001");
      expect(await t.approvals.sync()).toMatchObject({ executed: 1, resumed: 1, errors: 0 });
      expect(t.sender.sends()).toBe(0);
      const [l] = await q<{ status: string; entry_amounts: Record<string, string> }>("SELECT status, entry_amounts FROM legs WHERE take_id = $1", [TAKE_ID]);
      expect(l!.status).toBe("open"); // a trim keeps the leg open
      expect(await takeStatus()).toBe("open");
    });
  });

  it("store: concurrent requests for one step leave exactly one active approval", async () => {
    const store = createPgApprovalStore(db!.pool);
    const payload = {
      action: { kind: "native" as const, action: { kind: "transferHbar" as const, to: "0.0.3003", tinybars: "1" } },
      owner: OWNER,
      operator: OPERATOR_ID,
      memo: "m",
      source: "step" as const,
      stage: "postCore" as const,
      reasons: [],
      scheduleCreateHash: "sha256:00",
      expirySec: 60,
    };
    const base = { takeId: TAKE_ID, stepId: "s1", idempotencyKey: `${TAKE_ID}:s1`, innerTxHash: "sha256:11", dryRun: true, payload, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const results = await Promise.all([store.insert({ ...base, id: "apr_a" }), store.insert({ ...base, id: "apr_b" }), store.insert({ ...base, id: "apr_c" })]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.record.id)).size).toBe(1);
    // once resolved a new approval may be inserted for the key
    const first = results.find((r) => r.created)!.record;
    expect(await store.resolve(first.id, "expired", { at: new Date().toISOString() })).toMatchObject({ status: "expired" });
    expect(await store.resolve(first.id, "executed", { at: new Date().toISOString() })).toBeUndefined();
    expect((await store.insert({ ...base, id: "apr_d" })).created).toBe(true);
    expect(await store.countForKey(base.idempotencyKey)).toBe(2);
  });

  it("no owner account: falls back to the plain needs_approval block", async () => {
    const t = build(true, { owner: undefined });
    const report = await t.executor.executePlan(TAKE_ID, planOf(steps()));
    expect(report.steps.find((s) => s.stepId === "s1")!.error).toMatch(/needs_approval\(postCore\).*approval unavailable: no owner account/);
    expect(t.created).toHaveLength(0);
    expect(await q("SELECT 1 FROM approvals")).toHaveLength(0);
  });
});
