import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createManualClock } from "../lib/clock.js";
import { createPolicyEngine } from "../policy/index.js";
import { createMemorySpendStore } from "../policy/spend.js";
import { testProfile } from "../policy/fixtures.js";
import type { PolicyContext } from "../shared/schemas.js";
import { polymarketGateRules, polymarketOrderRules, type PolymarketPolicyConfig } from "./policy.js";
import { TAKE } from "./testkit.js";

const cfg = (over: Partial<PolymarketPolicyConfig> = {}): PolymarketPolicyConfig => ({
  enabled: true,
  takeBudgetUsd: 10,
  dailyBudgetUsd: 20,
  floatCeilingUsd: 25,
  minEdge: 0.05,
  kellyK: 0.25,
  eligible: () => true,
  settledFloatUsd: async () => 25,
  ...over,
});

function engine(over: { cfg?: PolymarketPolicyConfig | null; riskDial?: number; network?: "mainnet" | "testnet" } = {}) {
  const store = createMemorySpendStore();
  const clock = createManualClock(1_800_000_000_000);
  const pm = over.cfg === null ? undefined : (over.cfg ?? cfg());
  const e = createPolicyEngine({ network: over.network ?? "mainnet", profile: testProfile({ riskDial: over.riskDial ?? 2 }), spendStore: store, clock, ...(pm ? { polymarket: pm } : {}) });
  return { e, store, clock };
}

const order = (params: Record<string, unknown> = {}, usdValue = 5): PolicyContext =>
  ({
    network: "mainnet",
    phase: "execute",
    takeId: TAKE,
    venue: "polymarket",
    action: "buy",
    actor: "agent",
    usdValue,
    // undefined removes a default (JSON params cannot carry undefined)
    params: Object.fromEntries(Object.entries({ kind: "polymarket", side: "buy", price: 0.5, size: 10, edge: 0.1, kellyK: 0.25, floatUsd: 25, openExposureUsd: 0, ...params }).filter(([, v]) => v !== undefined)),
  }) as PolicyContext;

const rulesOf = (d: { reasons: { rule: string; severity: string }[] }): string[] => d.reasons.filter((r) => r.severity === "block").map((r) => r.rule);

describe("Polymarket policy (postNormalize rules)", () => {
  it("allows a well-formed buy within every limit", async () => {
    const { e } = engine();
    const d = await e.evaluate("postNormalize", order());
    expect(d.outcome).toBe("allow");
  });

  it("denies everything when the feature is off or the config is missing (fail closed)", async () => {
    expect(rulesOf(await engine({ cfg: cfg({ enabled: false }) }).e.evaluate("postNormalize", order()))).toContain("poly_disabled");
    expect(rulesOf(await engine({ cfg: null }).e.evaluate("postNormalize", order()))).toContain("poly_disabled");
  });

  it("is mainnet only and needs risk dial 2", async () => {
    expect(rulesOf(await engine({ riskDial: 1 }).e.evaluate("postNormalize", order()))).toContain("poly_risk_dial");
    const testnet = await engine({ network: "testnet" }).e.evaluate("postNormalize", { ...order(), network: "testnet" });
    expect(rulesOf(testnet)).toContain("poly_network");
  });

  it("denies new positions for an account that failed the geoblock check or whose check threw", async () => {
    expect(rulesOf(await engine({ cfg: cfg({ eligible: () => false }) }).e.evaluate("postNormalize", order()))).toContain("poly_not_eligible");
    expect(rulesOf(await engine({ cfg: (({ eligible: _e, ...rest }) => rest)(cfg()) }).e.evaluate("postNormalize", order()))).toContain("poly_not_eligible");
  });

  it("enforces the minimum edge, the Kelly cap and the USD value", async () => {
    const { e } = engine();
    expect(rulesOf(await e.evaluate("postNormalize", order({ edge: 0.04 })))).toContain("poly_min_edge");
    expect(rulesOf(await e.evaluate("postNormalize", order({ edge: undefined })))).toContain("poly_edge_missing");
    expect(rulesOf(await e.evaluate("postNormalize", order({ kellyK: 0.5 })))).toContain("poly_kelly_cap");
    expect(rulesOf(await e.evaluate("postNormalize", { ...order(), usdValue: undefined }))).toContain("poly_usd_unavailable");
    expect(rulesOf(await e.evaluate("postNormalize", order({ price: 0.9, size: 10 }, 5)))).toContain("poly_usd_mismatch");
  });

  it("enforces the per-take and daily budgets from the spend ledger", async () => {
    const { e, store, clock } = engine();
    await store.add({ takeId: TAKE, usd: 8, asset: "poly.USDC", kind: "trade", tsMs: clock.now() - 1_000 });
    expect(rulesOf(await e.evaluate("postNormalize", order({}, 5)))).toContain("poly_take_budget");
    await store.add({ takeId: "0xother", usd: 14, asset: "poly.USDC", kind: "trade", tsMs: clock.now() - 1_000 });
    expect(rulesOf(await e.evaluate("postNormalize", { ...order({}, 1), takeId: "0xfresh" }))).toContain("poly_daily_budget");
    // spend older than a day, and spend that is not Polymarket's, never counts
    const fresh = engine();
    await fresh.store.add({ takeId: TAKE, usd: 9, asset: "poly.USDC", kind: "trade", tsMs: fresh.clock.now() - 2 * 86_400_000 });
    await fresh.store.add({ takeId: TAKE, usd: 9, asset: "SAUCE", kind: "trade", tsMs: fresh.clock.now() });
    const ctx = order({}, 5);
    expect(rulesOf(await fresh.e.evaluate("postNormalize", ctx)).filter((r) => r === "poly_daily_budget")).toEqual([]);
  });

  it("a replacement only adds what it costs beyond the order it replaces", async () => {
    const { e, store, clock } = engine();
    await store.add({ takeId: TAKE, usd: 8, asset: "poly.USDC", kind: "trade", tsMs: clock.now() - 1 });
    expect(rulesOf(await e.evaluate("postNormalize", order({ price: 0.5, size: 10, replacesUsd: 5 }, 5)))).not.toContain("poly_take_budget");
  });

  it("enforces the float ceiling and spends only the settled float", async () => {
    expect(rulesOf(await engine().e.evaluate("postNormalize", order({ openExposureUsd: 21 }, 5)))).toContain("poly_float_ceiling");
    expect(rulesOf(await engine({ cfg: cfg({ settledFloatUsd: async () => 4 }) }).e.evaluate("postNormalize", order({}, 5)))).toContain("poly_float_unsettled");
    // the ledger float minus what open orders lock is what is spendable
    expect(rulesOf(await engine({ cfg: cfg({ settledFloatUsd: async () => 8 }) }).e.evaluate("postNormalize", order({ openExposureUsd: 4 }, 5)))).toContain("poly_float_unsettled");
  });

  it("sells are close-only exits: never blocked by edge, budgets, eligibility or a disabled feature", async () => {
    const closing = (over: Partial<PolymarketPolicyConfig>) => engine({ cfg: cfg({ eligible: () => false, enabled: false, takeBudgetUsd: 0, dailyBudgetUsd: 0, settledFloatUsd: async () => 0, ...over }) });
    const d = await closing({}).e.evaluate("postNormalize", order({ side: "sell", edge: undefined }, 5));
    expect(d.outcome).toBe("allow");
    expect(rulesOf(await closing({}).e.evaluate("postNormalize", order({ side: "sell", price: 1.2 }, 5)))).toContain("poly_price_invalid");
  });

  it("any other Polymarket context (the planner's dry evaluation) needs the same gate", async () => {
    const plain: PolicyContext = { network: "mainnet", phase: "plan", takeId: TAKE, venue: "polymarket", action: "trade", actor: "agent", usdValue: 0, params: {} };
    expect((await engine().e.evaluate("postNormalize", plain)).outcome).toBe("allow");
    expect(rulesOf(await engine({ cfg: cfg({ enabled: false }) }).e.evaluate("postNormalize", plain))).toContain("poly_disabled");
    expect(rulesOf(await engine({ riskDial: 1 }).e.evaluate("postNormalize", plain))).toContain("poly_risk_dial");
    expect(rulesOf(await engine({ cfg: null }).e.evaluate("preTool", { ...plain, toolName: "polymarket_trade_tool" }))).toContain("poly_disabled");
  });

  it("property: an order passes only when every limit holds", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({ price: fc.double({ min: 0.01, max: 0.99, noNaN: true }), size: fc.double({ min: 0.01, max: 100, noNaN: true }), edge: fc.double({ min: -0.2, max: 0.5, noNaN: true }), take: fc.double({ min: 0, max: 15, noNaN: true }), day: fc.double({ min: 0, max: 30, noNaN: true }), settled: fc.double({ min: 0, max: 40, noNaN: true }), open: fc.double({ min: 0, max: 30, noNaN: true }) }),
        async (x) => {
          const usd = x.price * x.size;
          const rules = await polymarketOrderRules({ cfg: cfg({ settledFloatUsd: async () => x.settled }), network: "mainnet", riskDial: 2, params: { side: "buy", price: x.price, size: x.size, edge: x.edge, kellyK: 0.25, openExposureUsd: x.open }, usdValue: usd, spend: { takeUsd: x.take, dayUsd: x.day } });
          const ok = x.edge >= 0.05 && x.take + usd <= 10 + 1e-9 && x.day + usd <= 20 + 1e-9 && usd + x.open <= 25 + 1e-9 && usd <= x.settled - x.open + 1e-9;
          expect(rules.length === 0).toBe(ok);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("the gate helper reports each missing condition", () => {
    expect(polymarketGateRules({ cfg: cfg(), network: "mainnet", riskDial: 2 })).toEqual([]);
    expect(polymarketGateRules({ cfg: undefined, network: "testnet", riskDial: 0 }).map((r) => r.rule).sort()).toEqual(["poly_disabled", "poly_network", "poly_risk_dial"]);
  });
});
