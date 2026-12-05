// Polymarket legs in the planner (N12): thesis.events at risk dial 2+ on mainnet only, behind the policy gate, as an async-intent step that
// carries a zero quote (so the executor accounts for nothing and a skipped trade can never unwind the basket).
import { describe, expect, it } from "vitest";
import { planBasket } from "../agent/planner/index.js";
import { getCatalog } from "../catalog/index.js";
import { createManualClock } from "../lib/clock.js";
import { createMockLlm } from "../llm/index.js";
import { createPolicyEngine } from "../policy/index.js";
import type { VenueAdapter } from "../shared/ports.js";
import { makeTakeId } from "../shared/ids.js";
import { ProfileSchema, QuoteSchema, ThesisSchema, type RiskDial } from "../shared/schemas.js";
import { createPolymarketAdapter } from "./adapter.js";
import type { PolymarketPolicyConfig } from "./policy.js";

const NOW_MS = 1_800_000_000_000;
const TAKE_ID = makeTakeId("poly-planner");
const EVENTS = [{ question: "Will the SEC approve a spot HBAR ETF by September 30?", side: "yes" as const }, { question: "Will HBAR trade above $1 in 2026?", side: "no" as const }, { question: "A third event", side: "yes" as const }];

/** SaucerSwap stand-in quoting USDC <-> HBAR at $0.05. */
const swapper = (): VenueAdapter => ({
  id: "saucerswap_v2",
  networks: ["mainnet"],
  actions: ["swap"],
  executionKind: "evm",
  quote: async (req) => {
    const into = req.assetIn === "USDC";
    const out = into ? BigInt(req.amountIn) * 2000n : BigInt(req.amountIn) / 2000n;
    return QuoteSchema.parse({ venue: "saucerswap_v2", action: "swap", assetIn: req.assetIn, assetOut: req.assetOut ?? "HBAR", amountIn: req.amountIn, amountOut: out.toString(), minAmountOut: ((out * 99n) / 100n).toString(), priceImpactBps: 1, route: [req.assetIn, req.assetOut ?? "HBAR"], details: { executionKind: "evm" } });
  },
  buildTx: async () => ({ target: "0x00000000000000000000000000000000000000a1", calldata: "0x", value: "0" }),
  exitRoute: async (leg) => ({ venue: "saucerswap_v2", assets: [leg.asset, "USDC"], maxSlippageBps: 100 }),
});

const polyCfg = (over: Partial<PolymarketPolicyConfig> = {}): PolymarketPolicyConfig => ({ enabled: true, takeBudgetUsd: 10, dailyBudgetUsd: 20, floatCeilingUsd: 25, minEdge: 0.05, kellyK: 0.25, eligible: () => true, settledFloatUsd: async () => 25, ...over });

async function plan(o: { riskDial?: RiskDial; network?: "mainnet" | "testnet"; events?: typeof EVENTS; deps?: { enabled: boolean; budgetUsd: number } | undefined; cfg?: PolymarketPolicyConfig | undefined; withAdapter?: boolean } = {}) {
  const riskDial = o.riskDial ?? 2;
  const profile = ProfileSchema.parse({ riskDial });
  const policy = createPolicyEngine({ network: "mainnet", profile, ...(o.cfg ? { polymarket: o.cfg } : {}) });
  const thesis = ThesisSchema.parse({
    direction: "long",
    exposures: [{ factor: "HBAR adoption", sign: 1, assets: ["HBAR"] }],
    ...(o.events ? { events: o.events } : {}),
    horizonDays: 7,
    confidence: 0.6,
    assumptions: ["a spot ETF brings flows"],
    killConditions: [{ kind: "timeAfter", unix: NOW_MS / 1000 + 86_400 }],
  });
  const llm = createMockLlm({ objects: [{ legs: [{ id: "spot:HBAR", weight: 0.5, rationale: "core" }], summary: "" }] });
  const adapters: VenueAdapter[] = [swapper(), ...(o.withAdapter === false ? [] : [createPolymarketAdapter({ service: () => undefined })])];
  const snapshot = { prices: { "HBAR/USD": { pair: "HBAR/USD", price: 0.05, confidence: 0.001, publishTime: NOW_MS / 1000 - 3, source: "pyth" as const } }, change24hPct: {}, liquidityUsd: {} };
  return planBasket(
    { takeId: TAKE_ID, thesis, profile, riskDial, network: "mainnet", amountUsd: 100, snapshot },
    { llm, catalog: getCatalog("mainnet"), venues: adapters, clock: createManualClock(NOW_MS), policy, ...(o.deps ? { polymarket: o.deps } : {}) },
  );
}

const DEPS = { enabled: true, budgetUsd: 10 };

describe("Polymarket legs in the planner", () => {
  it("adds one leg and one async-intent step per thesis event (at most two), funded by the float, not the take", async () => {
    const r = await plan({ events: EVENTS, deps: DEPS, cfg: polyCfg() });
    const poly = r.legs.filter((l) => l.venue === "polymarket");
    expect(poly).toHaveLength(2);
    expect(poly[0]).toMatchObject({ action: "trade", asset: "USDC", weight: 0, amountUsd: 5, status: "planned", exitRoute: { venue: "polymarket" } });
    const step = r.plan.steps.find((s) => s.id === poly[0]!.stepIds[0])!;
    expect(step).toMatchObject({ kind: "asyncIntent", venue: "polymarket", action: "trade", usdValue: 0, requiresSimulation: false, dependsOn: [], legId: poly[0]!.id });
    expect(step.idempotencyKey).toBe(`${TAKE_ID}:${step.id}`);
    expect(step.compensation.action).toBe("none"); // a skipped or failed Polymarket step never unwinds the basket
    expect(step.params).toMatchObject({ kind: "polymarket", question: EVENTS[0]!.question, side: "yes", budgetUsd: 5, quote: { amountIn: "0", amountOut: "0", venue: "polymarket" } });
    // the basket's own weight is untouched: the HBAR leg keeps its share
    expect(r.legs.find((l) => l.asset === "HBAR")!.weight).toBeGreaterThan(0);
  });

  it("the take's leg budget is split across the events and capped by the Polymarket take budget", async () => {
    const r = await plan({ events: EVENTS.slice(0, 1), deps: { enabled: true, budgetUsd: 7 }, cfg: polyCfg() });
    expect(r.legs.find((l) => l.venue === "polymarket")!.amountUsd).toBe(7);
  });

  it.each([
    ["risk dial 1", { riskDial: 1 as RiskDial }],
    ["no events in the thesis", { events: undefined }],
    ["the module disabled in the planner deps", { deps: { enabled: false, budgetUsd: 10 } }],
    ["no planner deps at all", { deps: undefined }],
    ["no Polymarket adapter on the network", { withAdapter: false }],
  ])("plans no Polymarket leg: %s", async (_name, over) => {
    const r = await plan({ events: EVENTS, deps: DEPS, cfg: polyCfg(), ...over });
    expect(r.legs.some((l) => l.venue === "polymarket")).toBe(false);
  });

  it("the policy engine's gate decides: disabled or no Polymarket config means the leg is dropped with a note, never the plan", async () => {
    for (const cfg of [polyCfg({ enabled: false }), undefined]) {
      const r = await plan({ events: EVENTS, deps: DEPS, cfg });
      expect(r.legs.some((l) => l.venue === "polymarket")).toBe(false);
      expect(r.legs.some((l) => l.asset === "HBAR")).toBe(true);
      expect(r.diagnostics.notes.join("\n")).toMatch(/Polymarket leg .* skipped \(.*poly_disabled/);
      expect(r.diagnostics.rejected.some((x) => /poly_disabled/.test(x.reason))).toBe(true);
    }
  });
});
