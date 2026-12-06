// S6 integration: findings -> conviction drop -> trim -> further drop -> exit, the owner-approval path (approve / reject / expire),
// policy verdicts, hysteresis and the position floor. Mock LLM, mock HCS, manual clock, test DB, stub executor (dry-run).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../db/testing.js";
import { createMockHcsPublisher } from "../hcs/index.js";
import { createManualClock } from "../lib/clock.js";
import { createMockLlm } from "../llm/index.js";
import { makeTakeId } from "../shared/ids.js";
import type { PolicyDecision } from "../shared/schemas.js";
import { defaultProfile, type ExecutionReport } from "../shared/schemas.js";
import { createEvidenceAgent, type EvidenceAgentDeps } from "./agent.js";

const db: TestDb | undefined = await createTestDb();

const label = (polarity: 1 | -1, strength: number) => ({ polarity, strength, bearsOn: [], rationale: "r" });
const NEWS = (n: number) => ({ content: `Bearish headline ${n}`, sourceType: "news" as const, sourceRef: `https://example.test/${n}` });
const HOUR = 3_600_000;

describe.skipIf(!db)("conviction-driven trims and exits (postgres)", () => {
  const profile = defaultProfile(); // tauTrim 0.4, tauExit 0.2, trimPct 25
  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id, autonomy_level) VALUES ('default', 'auto')");
    await db!.pool.query("INSERT INTO profiles (user_id) VALUES ('default')");
  });
  afterAll(() => db?.drop());
  beforeEach(async () => {
    await db!.pool.query("UPDATE users SET autonomy_level = 'auto' WHERE id = 'default'");
  });

  async function openTake(): Promise<string> {
    const id = makeTakeId(`s6-${Math.random()}`);
    await db!.pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd, status) VALUES ($1, 'default', 'HBAR is going up', 'testnet', 40, 'open')", [id]);
    const thesis = { direction: "long", exposures: [{ factor: "HBAR price", sign: 1, assets: ["HBAR"] }], horizonDays: 14, confidence: 0.6, assumptions: ["HBAR holds"], killConditions: [{ kind: "drawdownBelow", bps: 2000 }] };
    await db!.pool.query("INSERT INTO theses (take_id, json, hash) VALUES ($1, $2::jsonb, $3)", [id, JSON.stringify(thesis), `h-${id}`]);
    return id;
  }

  function setup(labels: ReturnType<typeof label>[], over: Partial<EvidenceAgentDeps> & { reportFor?: (fn: string) => ExecutionReport } = {}) {
    const calls: { fn: "trimTake" | "exitTake"; args: unknown[] }[] = [];
    const report = (status: ExecutionReport["status"]): ExecutionReport => ({ takeId: "x", status, dryRun: true, steps: [], hcs: [] }) as unknown as ExecutionReport;
    const executor = {
      exitTake: async (...args: unknown[]) => (calls.push({ fn: "exitTake", args }), over.reportFor?.("exitTake") ?? report("closed")),
      trimTake: async (...args: unknown[]) => (calls.push({ fn: "trimTake", args }), over.reportFor?.("trimTake") ?? report("open")),
    };
    const hcs = createMockHcsPublisher();
    const clock = createManualClock(1_800_000_000_000);
    const { reportFor: _ignored, ...rest } = over;
    const agent = createEvidenceAgent({
      db: db!.pool,
      llm: createMockLlm({ objects: labels }),
      hcs,
      executor: executor as never,
      getProfile: async () => profile,
      clock,
      k: 0.5,
      guard: { cooldownMs: HOUR, rearmBand: 0.05, minRemainingFraction: 0.25 },
      pendingTtlMs: 10_000,
      ...rest,
    });
    return { agent, calls, hcs, clock };
  }

  it("findings -> trim (dry-run) -> noise does not trim again -> further drop -> exit; graph hash on every decision", async () => {
    const id = await openTake();
    const t = setup([label(-1, 1), label(-1, 0.1), label(-1, 0.6), label(-1, 1)]);

    const first = await t.agent.ingest(id, [NEWS(1)]); // 0.5 - 0.25 = 0.25: trim band
    expect(first?.decision.action).toBe("trim");
    expect(first?.acted).toBe("trim");
    expect(t.calls.map((c) => c.fn)).toEqual(["trimTake"]);
    const [, pct, , requestId, meta] = t.calls[0]!.args as [string, number, string, string, { conviction: number; tauTrim: number; findingIds: string[]; graphHash: string }];
    expect(pct).toBe(25);
    expect(requestId).toBe(`${id}:${first!.decisionId}`);
    expect(meta).toMatchObject({ conviction: first!.conviction, tauTrim: 0.4, graphHash: first!.graphHash });
    expect(meta.findingIds).toHaveLength(1);

    t.clock.advance(5 * HOUR); // even after the cooldown: same conviction band, no new trim
    const noise = await t.agent.ingest(id, [NEWS(2)]); // 0.25 - 0.05 = 0.2: still trim band
    expect(noise?.decision.action).toBe("trim");
    expect(noise?.acted).toBe("none");
    expect(noise?.note).toMatch(/already trimmed/);
    expect(t.calls).toHaveLength(1);

    const exit = await t.agent.ingest(id, [NEWS(3)]); // 0.2 - 0.15 = 0.05: below tauExit
    expect(exit?.decision.action).toBe("exit");
    expect(exit?.acted).toBe("exit");
    expect(t.calls.map((c) => c.fn)).toEqual(["trimTake", "exitTake"]);
    expect(t.calls[1]!.args[2]).toBe("agent");
    expect((t.calls[1]!.args[3] as { graphHash: string }).graphHash).toBe(exit!.graphHash);

    const convictions = t.hcs.ofType("CONVICTION");
    expect(convictions).toHaveLength(3);
    for (const env of convictions) expect(env.hashes?.graph).toMatch(/^sha256:/);
    expect(convictions[2]!.hashes?.graph).toBe(exit!.graphHash);
  });

  it("an exit is never held back by the trim guards (cooldown, band)", async () => {
    const id = await openTake();
    const t = setup([label(-1, 1), label(-1, 1)]);
    await t.agent.ingest(id, [NEWS(1)]);
    const exit = await t.agent.ingest(id, [NEWS(2)]); // immediately after, no clock advance
    expect(exit?.acted).toBe("exit");
  });

  it("re-arms after conviction recovers above tauTrim + band, then the cooldown applies", async () => {
    const id = await openTake();
    const t = setup([label(-1, 1), label(1, 1), label(-1, 1), label(-1, 1)]);
    expect((await t.agent.ingest(id, [NEWS(1)]))?.acted).toBe("trim"); // 0.25
    expect((await t.agent.ingest(id, [{ ...NEWS(2), sourceType: "news" }]))?.decision.action).toBe("hold"); // +0.25 -> 0.5 >= 0.45: re-armed
    const early = await t.agent.ingest(id, [NEWS(3)]); // 0.25 again, but inside the cooldown
    expect(early?.acted).toBe("none");
    expect(early?.note).toMatch(/cooldown/);
    t.clock.advance(HOUR);
    // 0.25 -> next finding: 0.0 would exit, so use the guard through a fresh drop: conviction is 0.25 and the label pushes to 0
    expect((await t.agent.ingest(id, [NEWS(4)]))?.acted).toBe("exit");
  });

  it("the floor caps repeated trims; the last trim is cut to what keeps the minimum position", async () => {
    const id = await openTake();
    const t = setup([label(-1, 1)], { guard: { cooldownMs: 0, rearmBand: 0, minRemainingFraction: 0.9 } });
    const out = await t.agent.ingest(id, [NEWS(1)]);
    expect(out?.acted).toBe("trim");
    expect(t.calls[0]!.args[1]).toBeCloseTo(10, 1); // 25% requested, only 10% fits above the 90% floor
    const id2 = await openTake();
    const t2 = setup([label(-1, 1)], { guard: { minRemainingFraction: 1 } });
    const blocked = await t2.agent.ingest(id2, [NEWS(1)]);
    expect(blocked?.acted).toBe("none");
    expect(blocked?.note).toMatch(/floor/);
    expect(t2.calls).toHaveLength(0);
  });

  it("approval path: needs_approval is parked, listed, approved once, and runs exactly once", async () => {
    await db!.pool.query("UPDATE users SET autonomy_level = 'ask' WHERE id = 'default'");
    const id = await openTake();
    const t = setup([label(-1, 1)]);
    const out = await t.agent.ingest(id, [NEWS(1)]);
    expect(out?.acted).toBe("awaiting_approval");
    expect(t.calls).toHaveLength(0);
    const pending = await t.agent.listPending(id);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ id: out!.decisionId, action: "trim", trimPct: 25, status: "pending", reason: "autonomy" });

    const [a, b] = await Promise.all([t.agent.approveDecision(id, out!.decisionId), t.agent.approveDecision(id, out!.decisionId)]);
    expect([a, b].filter((x) => x !== undefined)).toHaveLength(1);
    expect(t.calls.map((c) => c.fn)).toEqual(["trimTake"]);
    expect(await t.agent.approve(id)).toBeUndefined();
    expect(await t.agent.pending(id)).toBeUndefined();
    expect((await t.agent.listPending(id))[0]?.status).toBe("approved");
    expect(t.calls).toHaveLength(1);
  });

  it("reject: nothing runs, the decision is closed and cannot be approved afterwards", async () => {
    await db!.pool.query("UPDATE users SET autonomy_level = 'ask' WHERE id = 'default'");
    const id = await openTake();
    const t = setup([label(-1, 1)]);
    const out = await t.agent.ingest(id, [NEWS(1)]);
    const rejected = await t.agent.reject(id, out!.decisionId);
    expect(rejected).toMatchObject({ status: "rejected", action: "trim" });
    expect(await t.agent.approve(id, out!.decisionId)).toBeUndefined();
    expect(await t.agent.reject(id, out!.decisionId)).toBeUndefined();
    expect(t.calls).toHaveLength(0);
  });

  it("a parked decision expires after the TTL and can no longer be approved", async () => {
    await db!.pool.query("UPDATE users SET autonomy_level = 'ask' WHERE id = 'default'");
    const id = await openTake();
    const t = setup([label(-1, 1)], { pendingTtlMs: 5_000 });
    const out = await t.agent.ingest(id, [NEWS(1)]);
    t.clock.advance(5_001);
    expect(await t.agent.pending(id)).toBeUndefined();
    expect((await t.agent.listPending(id))[0]).toMatchObject({ id: out!.decisionId, status: "expired" });
    expect(await t.agent.approveDecision(id, out!.decisionId)).toBeUndefined();
    expect(t.calls).toHaveLength(0);
    expect(await t.agent.expirePending()).toBe(0);
  });

  it("a later exit supersedes a parked trim; repeated identical decisions do not pile up", async () => {
    await db!.pool.query("UPDATE users SET autonomy_level = 'ask' WHERE id = 'default'");
    const id = await openTake();
    const t = setup([label(-1, 1), label(-1, 0.1), label(-1, 1)]);
    await t.agent.ingest(id, [NEWS(1)]); // trim parked
    await t.agent.ingest(id, [NEWS(2)]); // still trim band: no second parked trim
    expect((await t.agent.listPending(id)).filter((p) => p.status === "pending")).toHaveLength(1);
    const exit = await t.agent.ingest(id, [NEWS(3)]);
    const all = await t.agent.listPending(id);
    expect(all.filter((p) => p.status === "pending").map((p) => p.action)).toEqual(["exit"]);
    expect(all.filter((p) => p.status === "superseded")).toHaveLength(1);
    await t.agent.approve(id, exit!.decisionId);
    expect(t.calls.map((c) => c.fn)).toEqual(["exitTake"]);
  });

  it("policy: deny blocks the action, needs_approval parks it, a step-level needs_approval parks it too", async () => {
    const decision = (outcome: PolicyDecision["outcome"]): PolicyDecision => ({ stage: "preTool", outcome, reasons: [{ rule: "test_rule", message: "because", severity: outcome === "allow" ? "info" : "block" }] }) as PolicyDecision;
    const calls: string[] = [];
    const denyId = await openTake();
    const denied = setup([label(-1, 1)], { policy: { evaluate: async (stage) => (calls.push(stage), decision("deny")) } });
    const d = await denied.agent.ingest(denyId, [NEWS(1)]);
    expect(d?.acted).toBe("none");
    expect(d?.note).toMatch(/policy denied/);
    expect(denied.calls).toHaveLength(0);
    expect(calls).toEqual(["preTool"]);

    const parkId = await openTake();
    const parked = setup([label(-1, 1)], { policy: { evaluate: async () => decision("needs_approval") } });
    const p = await parked.agent.ingest(parkId, [NEWS(1)]);
    expect(p?.acted).toBe("awaiting_approval");
    expect(parked.calls).toHaveLength(0);
    expect((await parked.agent.pending(parkId))?.reason).toBe("policy");
    // the owner's approval answers the policy's needs_approval
    await parked.agent.approve(parkId);
    expect(parked.calls.map((c) => c.fn)).toEqual(["trimTake"]);

    const stepId = await openTake();
    const stepBlocked = setup([label(-1, 1)], {
      reportFor: () => ({ takeId: "x", status: "open", dryRun: true, hcs: [], steps: [{ stepId: "s", status: "failed", dryRun: true, error: "needs_approval(postNormalize): approval_required: over threshold" }] }) as unknown as ExecutionReport,
    });
    const s = await stepBlocked.agent.ingest(stepId, [NEWS(1)]);
    expect(s?.acted).toBe("awaiting_approval");
    expect((await stepBlocked.agent.pending(stepId))?.reason).toBe("policy");
  });

  it("an owner-approved decision whose step still needs approval goes to the approval service (N7) instead of stalling as 'approved'", async () => {
    const waiting = (): ExecutionReport =>
      ({
        takeId: "x",
        status: "partial",
        dryRun: false,
        hcs: [],
        steps: [{ stepId: "exit:l1", status: "submitted", dryRun: false, error: "approval_pending: apr_1 awaits the owner's ScheduleSign (0.0.9)", receipt: { awaitingApproval: true, approvalId: "apr_1", phase: "awaiting_approval" } }],
      }) as unknown as ExecutionReport;
    const parkId = await openTake();
    let approved = false;
    const t = setup([label(-1, 1)], {
      policy: { evaluate: async () => ({ stage: "preTool", outcome: "needs_approval", reasons: [{ rule: "test_rule", message: "because", severity: "warn" as const }] }) as PolicyDecision },
      reportFor: () => (approved ? waiting() : ({ takeId: "x", status: "open", dryRun: true, steps: [], hcs: [] } as unknown as ExecutionReport)),
    });
    expect((await t.agent.ingest(parkId, [NEWS(1)]))?.acted).toBe("awaiting_approval");
    approved = true;
    const out = await t.agent.approveDecision(parkId);
    // the executor was told the owner approved this decision: it schedules the step for the owner's signature instead of blocking
    const meta = t.calls[0]!.args.at(-1) as { ownerApproved?: { decisionId: string } };
    expect(meta.ownerApproved).toEqual({ decisionId: out!.decision.id });
    expect(out?.note).toMatch(/approval apr_1 is waiting/);
    // the decision is marked as handed to the approval service, not left as 'approved' with nothing executed
    expect(out?.decision.status).toBe("approval_scheduled");
    expect((await t.agent.listPending(parkId))[0]?.status).toBe("approval_scheduled");
    // nothing was logged as an executed trim: the cooldown does not start before the schedule executes
    expect((await db!.pool.query("SELECT 1 FROM conviction_actions WHERE take_id = $1", [parkId])).rowCount).toBe(0);
    // an automatic (not owner-approved) run never carries the flag
    const autoId = await openTake();
    const auto = setup([label(-1, 1)]);
    await auto.agent.ingest(autoId, [NEWS(1)]);
    expect((auto.calls[0]!.args.at(-1) as { ownerApproved?: unknown }).ownerApproved).toBeUndefined();
  });

  it("an owner-approved decision whose step needs approval with no approval service is blocked_by_policy, not left 'approved'", async () => {
    const blocked = (): ExecutionReport =>
      ({ takeId: "x", status: "open", dryRun: true, hcs: [], steps: [{ stepId: "trim:l1", status: "failed", dryRun: true, error: "needs_approval(postCore): approval_required: over threshold" }] }) as unknown as ExecutionReport;
    const parkId = await openTake();
    let approved = false;
    const t = setup([label(-1, 1)], {
      policy: { evaluate: async () => ({ stage: "preTool", outcome: "needs_approval", reasons: [{ rule: "test_rule", message: "because", severity: "warn" as const }] }) as PolicyDecision },
      reportFor: () => (approved ? blocked() : ({ takeId: "x", status: "open", dryRun: true, steps: [], hcs: [] } as unknown as ExecutionReport)),
    });
    expect((await t.agent.ingest(parkId, [NEWS(1)]))?.acted).toBe("awaiting_approval");
    approved = true;
    const out = await t.agent.approveDecision(parkId);
    expect(t.calls.map((c) => c.fn)).toEqual(["trimTake"]);
    expect(out?.decision.status).toBe("blocked_by_policy");
    expect(out?.note).toMatch(/needs_approval\(postCore\)/);
    // nothing executed: no action logged, so the cooldown does not start
    expect((await db!.pool.query("SELECT 1 FROM conviction_actions WHERE take_id = $1", [parkId])).rowCount).toBe(0);
    // what GET /takes/:id/pending reads: the decision is in the history with the clear status, nothing is pending
    const listed = await t.agent.listPending(parkId);
    expect(listed.map((d) => d.status)).toEqual(["blocked_by_policy"]);
    expect(await t.agent.pending(parkId)).toBeUndefined();
    // it cannot be approved a second time
    expect(await t.agent.approveDecision(parkId)).toBeUndefined();
  });
});
