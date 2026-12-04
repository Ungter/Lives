import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AmountSchema,
  GraphOpSchema,
  HcsEnvelopeSchema,
  KillConditionSchema,
  LegSchema,
  PlanSchema,
  PolicyDecisionSchema,
  ProfileSchema,
  RiskDialSchema,
  TakeIdSchema,
  TakeStatusSchema,
  ThesisResultSchema,
  ThesisSchema,
  defaultProfile,
} from "./schemas.js";
import { idempotencyKey, makeTakeId, takeSeedForPost } from "./ids.js";

const TAKE = `0x${"01".repeat(32)}`;

const thesis = {
  direction: "long",
  exposures: [{ factor: "HBAR beta", sign: 1, assets: ["HBAR"] }],
  horizonDays: 14,
  confidence: 0.6,
  assumptions: ["HBAR holds $0.20"],
  killConditions: [{ kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.18 }],
};

describe("Thesis (6.2)", () => {
  it("accepts a valid thesis; events are optional", () => {
    expect(ThesisSchema.parse(thesis).events).toBeUndefined();
    expect(ThesisSchema.parse({ ...thesis, events: [{ question: "ETF approved?", side: "yes" }] }).events).toHaveLength(1);
  });

  it("requires at least one kill condition and valid signs", () => {
    expect(ThesisSchema.safeParse({ ...thesis, killConditions: [] }).success).toBe(false);
    expect(ThesisSchema.safeParse({ ...thesis, exposures: [{ factor: "x", sign: 2, assets: ["HBAR"] }] }).success).toBe(false);
    expect(ThesisSchema.safeParse({ ...thesis, confidence: 1.5 }).success).toBe(false);
  });

  it("validates every kill condition kind", () => {
    const ok = [
      { kind: "priceCross", pair: "HBAR/USD", op: ">", level: 1 },
      { kind: "healthFactorBelow", market: "HBAR", level: 1.1 },
      { kind: "timeAfter", unix: 1_800_000_000 },
      { kind: "drawdownBelow", bps: 1500 },
      { kind: "evidence", convictionBelow: 0.2 },
    ];
    for (const c of ok) expect(KillConditionSchema.safeParse(c).success, c.kind).toBe(true);
    expect(KillConditionSchema.safeParse({ kind: "priceCross", pair: "hbar", op: "<", level: 1 }).success).toBe(false);
    expect(KillConditionSchema.safeParse({ kind: "magic" }).success).toBe(false);
  });

  it("models the three compile outcomes", () => {
    expect(ThesisResultSchema.safeParse({ ok: true, thesis }).success).toBe(true);
    expect(ThesisResultSchema.safeParse({ ok: false, needsClarification: { questions: ["Which level?"] } }).success).toBe(true);
    expect(ThesisResultSchema.safeParse({ ok: false, rejected: { reason: "not a market take" } }).success).toBe(true);
    expect(ThesisResultSchema.safeParse({ ok: false }).success).toBe(false);
  });
});

describe("Profile", () => {
  it("fills defaults and bounds the risk dial", () => {
    const p = defaultProfile("u1");
    expect(p).toMatchObject({ userId: "u1", riskDial: 1, maxLeverage: 1, bannedAssets: [], version: 1 });
    expect(p.caps.maxSlippageBps).toBe(100);
    expect(p.tauExit).toBeLessThan(p.tauTrim);
    expect(ProfileSchema.safeParse({ riskDial: 4 }).success).toBe(false);
    expect(fc.assert(fc.property(fc.integer({ min: 0, max: 3 }), (d) => RiskDialSchema.safeParse(d).success))).toBeUndefined();
  });
});

describe("Take, Leg and Plan", () => {
  it("has the section 8 take statuses", () => {
    expect(TakeStatusSchema.options).toEqual(["draft", "armed", "open", "partial", "closed", "rejected", "expired"]);
    expect(TakeIdSchema.safeParse(TAKE).success).toBe(true);
    expect(TakeIdSchema.safeParse("0x12").success).toBe(false);
  });

  it("requires reason and gainsIfRight on legs", () => {
    const leg = { id: "l1", venue: "saucerswap_v2", action: "swap", asset: "SAUCE", weight: 0.4, reason: "beta", gainsIfRight: "SAUCE rises with HBAR" };
    expect(LegSchema.parse(leg).status).toBe("planned");
    expect(LegSchema.safeParse({ ...leg, reason: undefined }).success).toBe(false);
    expect(LegSchema.safeParse({ ...leg, gainsIfRight: undefined }).success).toBe(false);
    expect(LegSchema.safeParse({ ...leg, weight: 1.2 }).success).toBe(false);
  });

  it("parses a plan DAG with defaults", () => {
    const plan = PlanSchema.parse({
      takeId: TAKE,
      network: "testnet",
      notionalUsd: 100,
      steps: [
        {
          id: "s1", kind: "evm", venue: "saucerswap_v2", action: "swap",
          compensation: { action: "keepAsCash", description: "keep USDC" },
          requiresSimulation: true, idempotencyKey: `${TAKE}:s1`,
        },
        {
          id: "s2", kind: "native", venue: "hedera_core", action: "associate", dependsOn: ["s1"],
          compensation: { action: "none", description: "n/a" },
          requiresSimulation: false, idempotencyKey: `${TAKE}:s2`,
        },
      ],
    });
    expect(plan.version).toBe(1);
    expect(plan.steps[0]?.dependsOn).toEqual([]);
    expect(plan.steps[0]?.preconditions).toEqual([]);
    expect(PlanSchema.safeParse({ ...plan, steps: [] }).success).toBe(false);
  });

  it("amounts are non-negative integer strings", () => {
    expect(AmountSchema.safeParse("100000000").success).toBe(true);
    for (const bad of ["-1", "1.5", "1e9", ""]) expect(AmountSchema.safeParse(bad).success, bad).toBe(false);
  });
});

describe("ids", () => {
  it("makes deterministic bytes32 take ids and idempotency keys", () => {
    expect(TakeIdSchema.safeParse(makeTakeId()).success).toBe(true);
    expect(makeTakeId(takeSeedForPost("123"))).toBe(makeTakeId("x:123"));
    expect(makeTakeId()).not.toBe(makeTakeId());
    expect(idempotencyKey(TAKE, "s1")).toBe(`${TAKE}:s1`);
  });
});

describe("Graph ops and HCS envelope", () => {
  it("parses all six op kinds", () => {
    const ops = [
      { op: "add", node: { type: "hypothesis", content: "HBAR holds $0.20" } },
      { op: "edit", id: "n1", patch: { status: "disproved" } },
      { op: "link", from: "n1", to: "n2" },
      { op: "remove", id: "n3" },
      { op: "fold", ids: ["n4"], summary: "receipt folded" },
      { op: "unfold", ids: ["n4"] },
    ];
    for (const op of ops) expect(GraphOpSchema.safeParse(op).success, op.op).toBe(true);
    expect(GraphOpSchema.safeParse({ op: "add", node: { type: "rumor", content: "x" } }).success).toBe(false);
    expect(GraphOpSchema.safeParse({ op: "explode" }).success).toBe(false);
  });

  it("validates the envelope", () => {
    const env = { v: 1, type: "EXIT", takeId: TAKE, ts: "2026-12-04T00:00:00.000Z", body: { reason: "rule", source: "rule" } };
    expect(HcsEnvelopeSchema.safeParse(env).success).toBe(true);
    expect(HcsEnvelopeSchema.safeParse({ ...env, v: 2 }).success).toBe(false);
    expect(HcsEnvelopeSchema.safeParse({ ...env, type: "UNKNOWN" }).success).toBe(false);
    expect(HcsEnvelopeSchema.safeParse({ ...env, hashes: { graph: "sha256:short" } }).success).toBe(false);
  });

  it("models policy decisions", () => {
    const d = PolicyDecisionSchema.parse({ stage: "postNormalize", outcome: "deny", reasons: [{ rule: "cap.perTx", message: "over cap" }] });
    expect(d.reasons[0]?.severity).toBe("block");
    expect(PolicyDecisionSchema.safeParse({ stage: "later", outcome: "allow" }).success).toBe(false);
  });
});
