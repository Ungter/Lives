import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { getCatalog } from "../../catalog/index.js";
import { parseEnv } from "../../config/env.js";
import { createManualClock } from "../../lib/clock.js";
import { hederaIdToEvmAddress } from "../../lib/rpc.js";
import { createMockLlm } from "../../llm/index.js";
import type { MirrorClient } from "../../lib/mirror.js";
import type { PolicyEngine, VenueAdapter } from "../../shared/ports.js";
import { makeTakeId } from "../../shared/ids.js";
import {
  BasketPlanSchema,
  PolicyDecisionSchema,
  ProfileSchema,
  QuoteSchema,
  ThesisSchema,
  type Network,
  type PlanStep,
  type PolicyContext,
  type PriceTick,
  type RiskDial,
} from "../../shared/schemas.js";
import { getVenueAdapters } from "../../venues/index.js";
import { VenueRateLimitedError, VenueRevertError } from "../../venues/common.js";
import { STADER_MAINNET } from "../../venues/stader/abi.js";
import { createFakeChain, pool, type FakePool } from "../../venues/testing.js";
import type { SodaxGateway } from "../../venues/sodax/gateway.js";
import {
  ALL_INSTRUMENTS,
  INSTRUMENT_MIN_DIAL,
  PlanningError,
  allowedInstruments,
  enumerateCandidates,
  heuristicWeights,
  isLegRejection,
  micros,
  normalizeWeights,
  planBasket,
  reserveFraction,
  signCheck,
  type InstrumentKind,
  type PlanBasketResult,
} from "./index.js";

const env = parseEnv({});
const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;
const TAKE = makeTakeId("planner-test");
const HBAR = 10n ** 8n;
const U6 = 10n ** 6n;

const tick = (pair: string, price: number): PriceTick => ({ pair, price, confidence: price / 1000, publishTime: NOW - 3, source: "pyth" });
const snapshot = (hbar: number) => ({ prices: { "HBAR/USD": tick("HBAR/USD", hbar) }, change24hPct: {}, liquidityUsd: {} });

const thesisOf = (exposures: Array<{ factor: string; sign: 1 | -1; assets: string[] }>) =>
  ThesisSchema.parse({
    direction: exposures.every((e) => e.sign === 1) ? "long" : "short",
    exposures,
    horizonDays: 7,
    confidence: 0.6,
    assumptions: ["the view holds"],
    killConditions: [{ kind: "timeAfter", unix: NOW + 86_400 }],
  });

const bonzo = (): VenueAdapter => ({
  id: "bonzo",
  networks: ["testnet"],
  actions: ["supply", "borrow", "repay", "withdraw"],
  executionKind: "evm",
  quote: async (req) =>
    QuoteSchema.parse({
      venue: "bonzo",
      action: req.action,
      assetIn: req.assetIn,
      assetOut: req.assetOut ?? req.assetIn,
      amountIn: req.amountIn,
      amountOut: req.amountIn,
      minAmountOut: req.amountIn,
      priceImpactBps: 0,
      route: [req.assetIn],
    }),
  buildTx: async () => {
    throw new Error("unused");
  },
  exitRoute: async (leg) => ({ venue: "bonzo", assets: [leg.asset], maxSlippageBps: 0 }),
});

// --- testnet world --------------------------------------------------------------------------------------------------------------------
const TWHBAR = hederaIdToEvmAddress("0.0.15058");
const TSAUCE = hederaIdToEvmAddress("0.0.1183558");
const TUSDC = hederaIdToEvmAddress("0.0.5449");
const testnetV1 = [pool(TWHBAR, TSAUCE, 2_000_000n * HBAR, 1_133_000n * U6), pool(TWHBAR, TUSDC, 2_000_000n * HBAR, 50_000n * U6)];
const testnetV2 = [pool(TWHBAR, TUSDC, 4_000_000n * HBAR, 100_000n * U6, 3000), pool(TWHBAR, TSAUCE, 4_000_000n * HBAR, 2_200_000n * U6, 3000)];

interface World {
  llm: ReturnType<typeof createMockLlm>;
  venues: VenueAdapter[];
  catalog: ReturnType<typeof getCatalog>;
  clock: ReturnType<typeof createManualClock>;
}

function testnetWorld(opts: { v1?: FakePool[]; v2?: FakePool[]; withBonzo?: boolean; objects?: unknown[] } = {}): World {
  const chain = createFakeChain({ network: "testnet", env, v1Pools: opts.v1 ?? testnetV1, v2Pools: opts.v2 ?? testnetV2, mintFeeTinycent: 1_000_000_000n });
  const clock = createManualClock(NOW_MS);
  const fetchImpl = (async () => new Response(JSON.stringify({ current_rate: { cent_equivalent: 1_000, hbar_equivalent: 20 } }), { status: 200 })) as typeof fetch;
  const venues = getVenueAdapters("testnet", { env, evmRead: chain.read, clock, fetchImpl, extraAdapters: opts.withBonzo === false ? [] : [bonzo()] });
  return { llm: createMockLlm({ objects: opts.objects ?? [] }), venues, catalog: getCatalog("testnet"), clock };
}

function inputFor(network: Network, riskDial: RiskDial, exposures: Array<{ factor: string; sign: 1 | -1; assets: string[] }>, profileOver: Record<string, unknown> = {}, amountUsd = 250) {
  return {
    takeId: TAKE,
    thesis: thesisOf(exposures),
    profile: ProfileSchema.parse({ riskDial, ...profileOver }),
    riskDial,
    network,
    amountUsd,
    snapshot: snapshot(network === "testnet" ? 0.025 : 0.05),
  };
}

const weights = (legs: Array<[string, number]>) => ({ legs: legs.map(([id, weight]) => ({ id, weight, rationale: `because ${id}` })), summary: "" });

function assertDag(steps: readonly PlanStep[]): void {
  const seen = new Set<string>();
  for (const s of steps) {
    for (const d of s.dependsOn) expect(seen.has(d), `${s.id} depends on unknown or later step ${d}`).toBe(true);
    expect(seen.has(s.id), `duplicate step ${s.id}`).toBe(false);
    seen.add(s.id);
  }
}

function assertPlanInvariants(r: PlanBasketResult): void {
  expect(BasketPlanSchema.safeParse({ plan: r.plan, legs: r.legs }).success).toBe(true);
  assertDag(r.plan.steps);
  const keys = new Set<string>();
  for (const s of r.plan.steps) {
    expect(s.idempotencyKey).toBe(`${TAKE}:${s.id}`);
    expect(keys.has(s.idempotencyKey)).toBe(false);
    keys.add(s.idempotencyKey);
    expect(s.compensation.description.length).toBeGreaterThan(0);
    expect(s.requiresSimulation).toBe(s.kind === "evm");
  }
  for (const leg of r.legs) {
    expect(leg.reason.length).toBeGreaterThan(0);
    expect(leg.gainsIfRight.length).toBeGreaterThan(0);
    expect(leg.exitRoute).toBeDefined();
    expect(leg.stepIds.length).toBeGreaterThan(0);
    for (const id of leg.stepIds) expect(r.plan.steps.find((s) => s.id === id)?.legId).toBe(leg.id);
    expect(leg.weight).toBeGreaterThan(0);
    expect(leg.status).toBe("planned");
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------

describe("risk dial x instrument table (PROPOSAL 6.3)", () => {
  it("gates instruments exactly as the table says", () => {
    expect(allowedInstruments(0)).toEqual(["spot"]);
    expect(allowedInstruments(1)).toEqual(["spot", "liquidStaking", "lp"]);
    expect(allowedInstruments(2)).toEqual(["spot", "liquidStaking", "lp", "lendingYield"]);
    expect(allowedInstruments(3)).toEqual(["spot", "liquidStaking", "lp", "lendingYield", "shortBorrow", "leverage"]);
    for (const k of ALL_INSTRUMENTS) for (const dial of [0, 1, 2, 3] as const) expect(allowedInstruments(dial).includes(k)).toBe(INSTRUMENT_MIN_DIAL[k] <= dial);
  });

  // exhaustive: dial x sign x network for the HBAR exposure, with every adapter present
  const cases: Array<{ network: Network; dial: RiskDial; sign: 1 | -1; maxLeverage: number; expected: InstrumentKind[] }> = [];
  for (const network of ["testnet", "mainnet"] as const) {
    for (const dial of [0, 1, 2, 3] as const) {
      const longs: InstrumentKind[] = ["spot"];
      if (dial >= 1) longs.push(network === "mainnet" ? "liquidStaking" : "lp");
      if (dial >= 1 && network === "mainnet") longs.push("lp");
      if (dial >= 2) longs.push("lendingYield");
      for (const maxLeverage of [1, 2]) {
        const withLeverage = [...longs, ...(dial >= 3 && maxLeverage > 1 ? (["leverage"] as InstrumentKind[]) : [])];
        cases.push({ network, dial, sign: 1, maxLeverage, expected: withLeverage });
      }
      cases.push({ network, dial, sign: -1, maxLeverage: 1, expected: dial >= 3 ? ["shortBorrow"] : [] });
    }
  }

  it.each(cases)("$network dial $dial sign $sign maxLeverage $maxLeverage -> $expected", ({ network, dial, sign, maxLeverage, expected }) => {
    const chain = createFakeChain({ network });
    const adapters = getVenueAdapters(network, { env, evmRead: chain.read, extraAdapters: network === "testnet" ? [bonzo()] : [] });
    // On mainnet the lender is SODAX's money market (no Bonzo): borrowing and lending exist through the sodax adapter.
    const { candidates, rejected } = enumerateCandidates({
      exposures: [{ factor: "HBAR price", sign, assets: ["HBAR"] }],
      riskDial: dial,
      profile: ProfileSchema.parse({ riskDial: dial, maxLeverage }),
      catalog: getCatalog(network),
      adapters,
      network,
      fundingAsset: "USDC",
    });
    expect(candidates.map((c) => c.instrument).sort()).toEqual([...expected].sort());
    for (const c of candidates) expect(c.signOk).toBe(true);
    if (sign === -1) expect(rejected.some((r) => r.reason.startsWith("sign check failed"))).toBe(true);
    if (sign === 1 && dial >= 3) expect(rejected.some((r) => r.id.startsWith("shortBorrow:") && r.reason.startsWith("sign check failed"))).toBe(true);
  });

  it("sign check: instruments gain in the right direction only", () => {
    for (const k of ALL_INSTRUMENTS) {
      const up = signCheck(k, 1, "HBAR price", "HBAR");
      const down = signCheck(k, -1, "HBAR price", "HBAR");
      expect(up.ok).toBe(k !== "shortBorrow");
      expect(down.ok).toBe(k === "shortBorrow");
      expect(up.text.length).toBeGreaterThan(10);
    }
    expect(signCheck("shortBorrow", 1, "HBAR price", "HBAR").text).toContain("Wrong direction");
  });

  it("never lists the funding asset as a buy, banned assets, or off-catalog assets", () => {
    const chain = createFakeChain({ network: "testnet" });
    const adapters = getVenueAdapters("testnet", { env, evmRead: chain.read });
    const out = enumerateCandidates({
      exposures: [{ factor: "x", sign: 1, assets: ["USDC", "SAUCE", "HBAR", "TSLA"] }],
      riskDial: 0,
      profile: ProfileSchema.parse({ bannedAssets: ["SAUCE"] }),
      catalog: getCatalog("testnet"),
      adapters,
      network: "testnet",
      fundingAsset: "USDC",
    });
    expect(out.candidates.map((c) => c.id)).toEqual(["spot:HBAR"]);
    expect(out.rejected.map((r) => r.id)).toEqual(expect.arrayContaining(["spot:SAUCE", "*:TSLA"]));
  });
});

describe("weight normalizer (fast-check laws)", () => {
  const venues = ["saucerswap_v1", "saucerswap_v2", "stader", "bonzo", "sodax"];
  const inputsArb = fc.array(fc.record({ venue: fc.constantFrom(...venues), weight: fc.oneof(fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: -2, max: 5, noNaN: false }), fc.constant(Number.NaN)) }), { minLength: 0, maxLength: 12 });
  const limitsArb = fc.record({
    maxLegWeight: fc.double({ min: 0, max: 1, noNaN: true }),
    maxVenueWeight: fc.double({ min: 0, max: 1, noNaN: true }),
    reserve: fc.double({ min: 0, max: 1, noNaN: true }),
  });
  const withIds = (xs: Array<{ venue: string; weight: number }>) => xs.map((x, i) => ({ id: `leg${i}`, ...x }));

  it("weights are >= 0, sum <= 1 - reserve, each <= per-leg max, per-venue sums <= venue max (exact in micro-units)", () => {
    fc.assert(
      fc.property(inputsArb, limitsArb, (raw, limits) => {
        const inputs = withIds(raw);
        const out = normalizeWeights(inputs, limits);
        expect(out).toHaveLength(inputs.length);
        const um = out.map(micros);
        for (const w of out) expect(w).toBeGreaterThanOrEqual(0);
        const budget = 1_000_000 - Math.ceil(limits.reserve * 1_000_000 - 1e-9);
        expect(um.reduce((s, x) => s + x, 0)).toBeLessThanOrEqual(Math.max(0, budget));
        const legCap = Math.floor(limits.maxLegWeight * 1_000_000 + 1e-9);
        for (const x of um) expect(x).toBeLessThanOrEqual(legCap);
        const byVenue = new Map<string, number>();
        inputs.forEach((i, idx) => byVenue.set(i.venue, (byVenue.get(i.venue) ?? 0) + um[idx]!));
        const venueCap = Math.floor(limits.maxVenueWeight * 1_000_000 + 1e-9);
        for (const sum of byVenue.values()) expect(sum).toBeLessThanOrEqual(venueCap);
        // real-number view with a micro tolerance
        expect(out.reduce((s, x) => s + x, 0)).toBeLessThanOrEqual(1 - limits.reserve + 1e-9);
      }),
      { numRuns: 500 },
    );
  });

  it("is idempotent", () => {
    fc.assert(
      fc.property(inputsArb, limitsArb, (raw, limits) => {
        const inputs = withIds(raw);
        const once = normalizeWeights(inputs, limits);
        const twice = normalizeWeights(inputs.map((i, idx) => ({ ...i, weight: once[idx]! })), limits);
        expect(twice).toEqual(once);
      }),
      { numRuns: 500 },
    );
  });

  it("never increases a weight beyond its (clamped) proposal and keeps order", () => {
    fc.assert(
      fc.property(inputsArb, limitsArb, (raw, limits) => {
        const inputs = withIds(raw);
        const out = normalizeWeights(inputs, limits);
        inputs.forEach((i, idx) => {
          const clamped = Number.isFinite(i.weight) ? Math.min(1, Math.max(0, i.weight)) : 0;
          expect(out[idx]!).toBeLessThanOrEqual(clamped + 1e-9);
        });
      }),
    );
  });

  it("scales pro rata: equal proposals stay equal", () => {
    const out = normalizeWeights(
      [
        { id: "a", venue: "v", weight: 0.9 },
        { id: "b", venue: "v", weight: 0.9 },
        { id: "c", venue: "w", weight: 0.9 },
      ],
      { maxLegWeight: 0.5, maxVenueWeight: 0.6, reserve: 0.1 },
    );
    expect(out[0]).toBe(out[1]);
    expect(out[0]! + out[1]!).toBeLessThanOrEqual(0.6 + 1e-9);
    expect(out[0]! + out[1]! + out[2]!).toBeLessThanOrEqual(0.9 + 1e-9);
  });

  it("handles empty input, full reserve and degenerate limits", () => {
    expect(normalizeWeights([], { maxLegWeight: 0.5, maxVenueWeight: 0.7, reserve: 0.1 })).toEqual([]);
    expect(normalizeWeights([{ id: "a", venue: "v", weight: 1 }], { maxLegWeight: 1, maxVenueWeight: 1, reserve: 1 })).toEqual([0]);
    expect(normalizeWeights([{ id: "a", venue: "v", weight: 1 }], { maxLegWeight: 0, maxVenueWeight: 1, reserve: 0 })).toEqual([0]);
    expect(normalizeWeights([{ id: "a", venue: "v", weight: 0.3 }], { maxLegWeight: 1, maxVenueWeight: 1, reserve: 0 })).toEqual([0.3]);
  });

  it("reserve fraction values HBAR in USD with 1%..25% bounds", () => {
    expect(reserveFraction(5, 0.05, 250)).toBe(0.01);
    expect(reserveFraction(5, 0.5, 10)).toBe(0.25);
    expect(reserveFraction(5, undefined, 250)).toBe(0.05);
    expect(reserveFraction(5, 0.25, 50)).toBeCloseTo(0.025, 6);
    expect(reserveFraction(5, 0.05, 0)).toBe(0.25);
  });

  it("heuristic fallback picks one primary instrument per exposure asset", () => {
    const evaluated = [
      { cand: { id: "lp:HBAR", instrument: "lp", exposureAsset: "HBAR", exposureSign: 1 } },
      { cand: { id: "spot:HBAR", instrument: "spot", exposureAsset: "HBAR", exposureSign: 1 } },
      { cand: { id: "spot:SAUCE", instrument: "spot", exposureAsset: "SAUCE", exposureSign: 1 } },
    ] as unknown as Parameters<typeof heuristicWeights>[0];
    const w = heuristicWeights(evaluated, 0.1);
    expect(Object.keys(w).sort()).toEqual(["spot:HBAR", "spot:SAUCE"]);
    expect(w["spot:HBAR"]).toBeCloseTo(0.45, 9);
  });
});

describe("planBasket on testnet", () => {
  const hbarSauce = [
    { factor: "HBAR ecosystem", sign: 1 as const, assets: ["HBAR", "SAUCE"] },
  ];

  it("builds a valid plan: legs with reasons, exit routes, DAG steps, idempotency keys, preconditions", async () => {
    const w = testnetWorld({ objects: [weights([["spot:HBAR", 0.8], ["spot:SAUCE", 0.6]])] });
    const r = await planBasket(inputFor("testnet", 0, hbarSauce), { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    assertPlanInvariants(r);
    expect(r.legs.map((l) => l.asset).sort()).toEqual(["HBAR", "SAUCE"]);
    expect(r.plan).toMatchObject({ takeId: TAKE, network: "testnet", notionalUsd: 250, createdAt: new Date(NOW_MS).toISOString() });
    for (const leg of r.legs) {
      expect(leg.reason).toContain(`because spot:${leg.asset}`); // the model's rationale is carried to the UI
      expect(leg.exitRoute?.assets.at(-1)).toBe("USDC");
      expect(leg.amountUsd).toBeCloseTo(leg.weight * 250, 4);
    }
    // swap steps: evm, simulated, with quote and preconditions
    const swapStep = r.plan.steps.find((s) => s.legId?.endsWith("SAUCE") && s.action === "swap")!;
    expect(swapStep.kind).toBe("evm");
    expect(swapStep.requiresSimulation).toBe(true);
    expect(swapStep.params).toMatchObject({ assetIn: "USDC", assetOut: "SAUCE" });
    const kinds = swapStep.preconditions.map((p) => p.kind);
    expect(kinds).toEqual(expect.arrayContaining(["balanceAtLeast", "approved", "associated"]));
    const approved = swapStep.preconditions.find((p) => p.kind === "approved")!;
    expect(approved.params).toMatchObject({ asset: "USDC", token: "0.0.5449" });
    expect(swapStep.compensation.action).toBe("rerouteToUsdc");
    expect(r.diagnostics.llmUsed).toBe(true);
    // the HBAR leg needs no association (native)
    const hbarSwap = r.plan.steps.find((s) => s.legId?.endsWith("HBAR") && s.action === "swap")!;
    expect(hbarSwap.preconditions.some((p) => p.kind === "associated")).toBe(false);
  });

  it("enforces per-leg max, per-venue max and the gas/HSS reserve on whatever the model proposes", async () => {
    const w = testnetWorld({ objects: [weights([["spot:HBAR", 1], ["spot:SAUCE", 1]])] });
    const input = inputFor("testnet", 0, hbarSauce, { caps: { maxLegWeight: 0.4, maxVenueWeight: 0.6, reserveHbar: 5 } });
    const r = await planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    for (const leg of r.legs) expect(leg.weight).toBeLessThanOrEqual(0.4 + 1e-9);
    const byVenue = new Map<string, number>();
    for (const leg of r.legs) byVenue.set(leg.venue, (byVenue.get(leg.venue) ?? 0) + leg.weight);
    for (const sum of byVenue.values()) expect(sum).toBeLessThanOrEqual(0.6 + 1e-9);
    expect(r.legs.reduce((s, l) => s + l.weight, 0)).toBeLessThanOrEqual(1 - r.diagnostics.reserve + 1e-9);
    expect(r.diagnostics.reserve).toBeGreaterThan(0);
    expect(r.diagnostics.proposed).toEqual({ "spot:HBAR": 1, "spot:SAUCE": 1 });
  });

  it("is deterministic: same inputs and same model answer give the same plan", async () => {
    const run = async () => {
      const w = testnetWorld({ objects: [weights([["spot:HBAR", 0.5], ["spot:SAUCE", 0.3]])] });
      const { diagnostics, ...plan } = await planBasket(inputFor("testnet", 0, hbarSauce), { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
      void diagnostics;
      return plan;
    };
    expect(await run()).toEqual(await run());
  });

  it("prices HBAR from a probe swap when the snapshot has no price", async () => {
    const w = testnetWorld({ objects: [weights([["spot:SAUCE", 0.5]])] });
    const input = { ...inputFor("testnet", 0, [{ factor: "SAUCE", sign: 1, assets: ["SAUCE"] }]), snapshot: undefined };
    const r = await planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    assertPlanInvariants(r);
    expect(r.diagnostics.notes.join(" ")).not.toContain("HBAR price unavailable");
  });

  it("rejects candidates whose price impact exceeds the cap and fails when none is left", async () => {
    const w = testnetWorld({ objects: [] });
    const input = inputFor("testnet", 0, hbarSauce, { caps: { maxPriceImpactBps: 1 } });
    await expect(planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock })).rejects.toMatchObject({
      name: "PlanningError",
      rejected: expect.arrayContaining([expect.objectContaining({ reason: expect.stringContaining("price impact") })]),
    });
  });

  it("drops only the legs that fail: thin pools block one asset, the other survives", async () => {
    const thin = [pool(TWHBAR, TSAUCE, 100n * HBAR, 56n * U6), ...testnetV1.slice(1)];
    const w = testnetWorld({ v1: thin, v2: [testnetV2[0]!], objects: [weights([["spot:HBAR", 0.5]])] });
    const r = await planBasket(inputFor("testnet", 0, hbarSauce), { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    expect(r.legs.map((l) => l.asset)).toEqual(["HBAR"]);
    expect(r.diagnostics.rejected.find((x) => x.id === "spot:SAUCE")?.reason).toMatch(/price impact|no venue/);
  });

  it("applies the venue minimum size at the final leg size", async () => {
    const w = testnetWorld({ objects: [weights([["spot:HBAR", 0.5]])] });
    const input = inputFor("testnet", 0, [{ factor: "HBAR", sign: 1, assets: ["HBAR"] }], {}, 0.6);
    await expect(planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock })).rejects.toThrow(/below the venue minimum/);
  });

  it("checks every leg with the PolicyEngine at postNormalize; deny drops the leg, needs_approval adds a precondition", async () => {
    const seen: PolicyContext[] = [];
    const policy: PolicyEngine = {
      evaluate: vi.fn(async (stage, ctx) => {
        seen.push(ctx);
        const sauce = ctx.assets?.[0] === "SAUCE";
        const big = (ctx.usdValue ?? 0) > 100 && ctx.assets?.[0] === "HBAR";
        return PolicyDecisionSchema.parse({
          stage,
          outcome: sauce ? "deny" : big ? "needs_approval" : "allow",
          reasons: sauce ? [{ rule: "bannedAsset", message: "SAUCE not allowed" }] : big ? [{ rule: "autonomy", message: "above the autonomy threshold" }] : [],
        });
      }),
      recordSpend: vi.fn(),
    };
    const w = testnetWorld({ objects: [weights([["spot:HBAR", 0.5]])] });
    const input = inputFor("testnet", 0, hbarSauce, { caps: { maxLegWeight: 0.5, maxVenueWeight: 1, perTxUsd: 1000, perTakeUsd: 1000 } }, 1000);
    const r = await planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock, policy });
    expect(r.legs.map((l) => l.asset)).toEqual(["HBAR"]);
    expect(r.diagnostics.rejected.find((x) => x.id === "spot:SAUCE")?.reason).toContain("policy denied");
    const first = r.plan.steps[0]!;
    expect(first.preconditions[0]).toMatchObject({ kind: "policyApproved" });
    expect(vi.mocked(policy.evaluate).mock.calls.every(([stage]) => stage === "postNormalize")).toBe(true);
    expect(seen.length).toBeGreaterThanOrEqual(3); // evaluated while screening and again at the final size
    expect(seen[0]).toMatchObject({ network: "testnet", phase: "plan", takeId: TAKE, venue: expect.stringMatching(/saucerswap/), action: "swap", actor: "agent" });
    expect(seen[0]!.profile?.riskDial).toBe(0);
  });

  it("falls back to heuristic weights when the model output stays invalid, but rethrows transport errors", async () => {
    const w = testnetWorld({ objects: [{ bad: 1 }, { bad: 2 }] });
    const r = await planBasket(inputFor("testnet", 0, hbarSauce), { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    assertPlanInvariants(r);
    expect(r.diagnostics.llmUsed).toBe(false);
    expect(r.diagnostics.notes.join(" ")).toContain("heuristic weights");
    const w2 = testnetWorld({});
    await expect(planBasket(inputFor("testnet", 0, hbarSauce), { llm: w2.llm, catalog: w2.catalog, venues: w2.venues, clock: w2.clock })).rejects.toThrow(/no queued object response/);
  });

  it("ignores model weights on unknown ids by rejecting the output (enum-constrained)", async () => {
    const w = testnetWorld({ objects: [weights([["spot:DOGE", 1]]), weights([["spot:HBAR", 0.3]])] });
    const r = await planBasket(inputFor("testnet", 0, [{ factor: "HBAR", sign: 1, assets: ["HBAR"] }]), { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    expect(r.legs.map((l) => l.asset)).toEqual(["HBAR"]);
    expect(r.diagnostics.llmUsed).toBe(true);
  });

  it("LP leg (dial 1): swap into the asset, then addLiquidity with NFT association and approvals to the position manager", async () => {
    const w = testnetWorld({ objects: [weights([["lp:HBAR", 0.5]])] });
    const r = await planBasket(inputFor("testnet", 1, [{ factor: "HBAR", sign: 1, assets: ["HBAR"] }]), { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    assertPlanInvariants(r);
    const leg = r.legs[0]!;
    expect(leg).toMatchObject({ venue: "saucerswap_v2", action: "addLiquidity", asset: "HBAR" });
    const lp = r.plan.steps.find((s) => s.action === "addLiquidity")!;
    expect(lp.dependsOn).toEqual([`${leg.id}.swap`]);
    const kinds = lp.preconditions.map((p) => p.kind);
    expect(kinds).toEqual(expect.arrayContaining(["balanceAtLeast", "approved", "associated"]));
    expect(lp.preconditions.find((p) => p.kind === "associated")?.params).toMatchObject({ asset: "LP-NFT", token: "0.0.1310436" });
    expect(lp.preconditions.find((p) => p.kind === "approved")?.params.spender).toBe(hederaIdToEvmAddress("0.0.1308184"));
    expect(leg.gainsIfRight).toContain("HBAR/USDC");
  });

  it("lending yield leg (dial 2): swap then supply through the lender adapter", async () => {
    const w = testnetWorld({ objects: [weights([["lendingYield:WHBAR", 0.4]])] });
    const r = await planBasket(inputFor("testnet", 2, [{ factor: "HBAR", sign: 1, assets: ["HBAR"] }]), { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    assertPlanInvariants(r);
    // Bonzo's Aave pool holds WHBAR, so the leg buys and supplies WHBAR for the HBAR exposure
    expect(r.legs[0]).toMatchObject({ venue: "bonzo", action: "supply", asset: "WHBAR" });
    expect(r.plan.steps[0]!.params).toMatchObject({ assetOut: "WHBAR" });
    expect(r.plan.steps.map((s) => s.action)).toEqual(["swap", "supply"]);
    expect(r.plan.steps[1]!.compensation.action).toBe("unwind");
  });

  it("short leg (dial 3): collateral, borrow, sell; borrowed share within the leverage cap", async () => {
    const w = testnetWorld({ objects: [weights([["shortBorrow:WHBAR", 0.4]])] });
    const input = inputFor("testnet", 3, [{ factor: "HBAR price", sign: -1, assets: ["HBAR"] }], { maxLeverage: 1 });
    const r = await planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    assertPlanInvariants(r);
    expect(r.legs[0]).toMatchObject({ venue: "bonzo", action: "borrow", asset: "WHBAR" });
    expect(r.plan.steps.map((s) => s.action)).toEqual(["supply", "borrow", "swap"]);
    const [supply, borrow, sell] = r.plan.steps;
    expect(borrow!.dependsOn).toEqual([supply!.id]);
    expect(sell!.dependsOn).toEqual([borrow!.id]);
    expect(sell!.params).toMatchObject({ assetIn: "WHBAR", assetOut: "USDC" });
    expect(supply!.usdValue).toBeCloseTo(r.legs[0]!.amountUsd!, 4);
    expect(borrow!.usdValue! / supply!.usdValue!).toBeLessThanOrEqual(1 + 1e-9); // <= maxLeverage (1x)
    expect(borrow!.usdValue! / supply!.usdValue!).toBeLessThanOrEqual(0.6 + 1e-9); // and <= the LTV bound
    expect(r.legs[0]!.gainsIfRight).toContain("falls");
  });

  it("leverage leg (dial 3, maxLeverage 2): five chained steps, effective leverage <= the profile cap", async () => {
    const w = testnetWorld({ objects: [weights([["leverage:WHBAR", 0.4]])] });
    const input = inputFor("testnet", 3, [{ factor: "HBAR", sign: 1, assets: ["HBAR"] }], { maxLeverage: 2 });
    const policy: PolicyEngine = { evaluate: vi.fn(async (stage) => PolicyDecisionSchema.parse({ stage, outcome: "allow", reasons: [] })), recordSpend: vi.fn() };
    const r = await planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock, policy });
    assertPlanInvariants(r);
    expect(r.plan.steps.map((s) => s.action)).toEqual(["swap", "supply", "borrow", "swap", "supply"]);
    const calls = vi.mocked(policy.evaluate).mock.calls.map(([, ctx]) => ctx.leverage);
    expect(Math.max(...calls.map((x) => x ?? 1))).toBeLessThanOrEqual(2);
    expect(Math.max(...calls.map((x) => x ?? 1))).toBeGreaterThan(1);
    const borrow = r.plan.steps.find((s) => s.action === "borrow")!;
    const supply = r.plan.steps[1]!;
    expect(borrow.usdValue! / supply.usdValue!).toBeLessThanOrEqual(1 + 1e-9);
  });

  it("fails clearly when the thesis has no tradable candidate (funding asset only, shorts below dial 3)", async () => {
    const w = testnetWorld({});
    const input = inputFor("testnet", 1, [{ factor: "cash", sign: 1, assets: ["USDC"] }]);
    await expect(planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock })).rejects.toBeInstanceOf(PlanningError);
    const input2 = inputFor("testnet", 1, [{ factor: "HBAR falls", sign: -1, assets: ["HBAR"] }]);
    await expect(planBasket(input2, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock })).rejects.toThrow(/sign check failed|no leg passed/);
  });

  it("rejects a catalog for the wrong network", async () => {
    const w = testnetWorld({});
    await expect(planBasket(inputFor("mainnet", 0, hbarSauce), { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock })).rejects.toThrow(/catalog is for testnet/);
  });
});

// --- mainnet world: Stader staking, SODAX stock leg, bridge in -----------------------------------------------------------------------------
const MWHBAR = hederaIdToEvmAddress("0.0.1456986");
const MUSDC = hederaIdToEvmAddress("0.0.456858");
const mainnetV2 = [pool(MWHBAR, MUSDC, 4_000_000n * HBAR, 200_000n * U6, 3000)];
const mainnetV1 = [pool(MWHBAR, MUSDC, 2_000_000n * HBAR, 100_000n * U6)];

function fakeMirror(): MirrorClient {
  return {
    baseUrl: "https://mirror.test",
    getAccount: async () => ({ account: STADER_MAINNET.treasuryAccountId, balance: { balance: 37_820_469_823_360_320 } }),
    getToken: async () => ({ token_id: STADER_MAINNET.hbarxTokenId, name: "HBARX", symbol: "HBARX", decimals: 8, type: "FUNGIBLE_COMMON", total_supply: "26107181240548111" }),
  } as unknown as MirrorClient;
}

function fakeSodax(): SodaxGateway {
  return {
    getSwapQuote: async (input) => {
      if (input.amount < 1_000n) throw new Error("amount below the solver minimum");
      // 1 USDC buys 1/250 of a TSLA token (8 dp); an extra 0.1% per $1k of size as impact
      const gross = (input.amount * 10n ** 2n) / 250n;
      return gross - (gross * input.amount) / (10n ** 12n);
    },
    submit: async () => ({ intentId: "0x1" }),
    status: async () => ({ state: "pending" }),
  };
}

function mainnetWorld(objects: unknown[]): World {
  const chain = createFakeChain({ network: "mainnet", env, v1Pools: mainnetV1, v2Pools: mainnetV2, mintFeeTinycent: 1_000_000_000n });
  const clock = createManualClock(NOW_MS);
  const fetchImpl = (async () => new Response(JSON.stringify({ current_rate: { cent_equivalent: 1_000, hbar_equivalent: 20 } }), { status: 200 })) as typeof fetch;
  const venues = getVenueAdapters("mainnet", { env, evmRead: chain.read, clock, fetchImpl, mirror: fakeMirror(), sodax: fakeSodax() });
  return { llm: createMockLlm({ objects }), venues, catalog: getCatalog("mainnet"), clock };
}

const STOCKS_ON = { enabled: true } as const;

describe("tokenized stock legs (N2)", () => {
  const tesla = (amount = 100) => inputFor("mainnet", 1, [{ factor: "Tesla", sign: 1, assets: ["TSLA"] }], {}, amount);
  const tslaLeg = (r: PlanBasketResult) => r.legs.find((l) => l.asset === "TSLA");

  it.each([
    ["STOCKS_ENABLED off", { stocks: { enabled: false }, eligible: true }],
    ["no stocks deps at all", { stocks: undefined, eligible: true }],
    ["user not eligible", { stocks: STOCKS_ON, eligible: false }],
    ["eligibility unknown", { stocks: STOCKS_ON, eligible: undefined }],
  ])("excludes stock legs: %s", async (_name, c) => {
    const w = mainnetWorld([weights([["spot:TSLA", 0.5]])]);
    const input = { ...tesla(), ...(c.eligible === undefined ? {} : { stocksEligible: c.eligible }) };
    await expect(planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock, ...(c.stocks ? { stocks: c.stocks } : {}) })).rejects.toThrow(/tokenized stock/);
  });

  it("an ineligible user still gets the non-stock legs of a mixed thesis", async () => {
    const w = mainnetWorld([weights([["spot:HBAR", 0.4]])]);
    const input = { ...inputFor("mainnet", 1, [{ factor: "mixed", sign: 1, assets: ["HBAR", "TSLA"] }], {}, 200), stocksEligible: false };
    const r = await planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock, stocks: STOCKS_ON });
    expect(r.legs.map((l) => l.asset)).toEqual(["HBAR"]);
    expect(r.diagnostics.rejected.some((x) => /TSLA/.test(x.reason))).toBe(true);
  });

  it("never offers stocks on testnet (not in the testnet catalog)", () => {
    expect(getCatalog("testnet").assets.some((a) => a.kind === "stock")).toBe(false);
    expect(getCatalog("mainnet").assets.filter((a) => a.kind === "stock").length).toBeGreaterThan(10);
  });

  it("a stock leg below the SODAX minimum merges into a sibling with the same exposure", async () => {
    // $100: AAPL 0.02 -> $2 < $5 minimum; merged into TSLA (same factor and sign), which has headroom under maxLegWeight
    const w = mainnetWorld([weights([["spot:TSLA", 0.3], ["spot:AAPL", 0.02]])]);
    const input = { ...inputFor("mainnet", 1, [{ factor: "US equities", sign: 1, assets: ["TSLA", "AAPL"] }], {}, 100), stocksEligible: true };
    const r = await planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock, stocks: STOCKS_ON });
    assertPlanInvariants(r);
    expect(r.legs.map((l) => l.asset)).toEqual(["TSLA"]);
    expect(r.diagnostics.notes.join("\n")).toMatch(/below the \$5 swap minimum: merged/);
    for (const l of r.legs) expect(l.amountUsd!).toBeGreaterThanOrEqual(5);
  });

  it("a sub-minimum stock leg with no sibling is dropped and its weight stays cash", async () => {
    const w = mainnetWorld([weights([["spot:HBAR", 0.3], ["spot:TSLA", 0.02]])]);
    const input = { ...inputFor("mainnet", 1, [{ factor: "mixed", sign: 1, assets: ["HBAR", "TSLA"] }], {}, 100), stocksEligible: true };
    const r = await planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock, stocks: STOCKS_ON });
    expect(tslaLeg(r)).toBeUndefined();
    expect(r.diagnostics.notes.join("\n")).toMatch(/stock leg .*TSLA.* dropped/);
  });

  it.each([
    ["reroute", "rerouteToUsdc"],
    ["cash", "keepAsCash"],
  ] as const)("STOCK_FAILURE_MODE=%s sets the stock step's compensation to %s", async (failureMode, action) => {
    const w = mainnetWorld([weights([["spot:TSLA", 0.5]])]);
    const r = await planBasket({ ...tesla(), stocksEligible: true }, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock, stocks: { enabled: true, failureMode } });
    const step = r.plan.steps.find((s) => s.legId === tslaLeg(r)!.id)!;
    expect(step.compensation.action).toBe(action);
  });
});

describe("planBasket on mainnet", () => {
  it("a rate-limited or reverting venue read rejects only that leg (public mainnet mirror throttles the V2 quoter)", async () => {
    for (const error of [new VenueRateLimitedError("mirror node /contracts/call is rate-limited on mainnet"), new VenueRevertError("no pool")]) {
      const w = mainnetWorld([weights([["spot:HBAR", 0.4]])]);
      const venues = w.venues.map((a) => (a.id === "saucerswap_v2" ? { ...a, quote: async () => Promise.reject(error) } : a));
      const r = await planBasket(inputFor("mainnet", 1, [{ factor: "HBAR price", sign: 1, assets: ["HBAR"] }], {}, 100), { llm: w.llm, catalog: w.catalog, venues, clock: w.clock });
      expect(r.legs.map((l) => l.asset)).toContain("HBAR");
      expect(r.legs.every((l) => l.venue !== "saucerswap_v2")).toBe(true);
      expect(r.diagnostics.rejected.some((x) => x.reason.includes(error.message))).toBe(true);
    }
    expect(isLegRejection(new VenueRateLimitedError("x"))).toBe(true);
    expect(isLegRejection(new TypeError("x"))).toBe(false);
  });

  it("liquid staking leg (dial 1): swap USDC -> HBAR then Stader stake, exit through Stader", async () => {
    const w = mainnetWorld([weights([["liquidStaking:HBARX", 0.5]])]);
    const r = await planBasket(inputFor("mainnet", 1, [{ factor: "HBAR", sign: 1, assets: ["HBAR"] }]), { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    assertPlanInvariants(r);
    const leg = r.legs[0]!;
    expect(leg).toMatchObject({ venue: "stader", action: "stake", asset: "HBARX" });
    expect(leg.exitRoute).toMatchObject({ venue: "stader", assets: ["HBARX", "HBAR"] });
    const [swap, stake] = r.plan.steps;
    expect(swap).toMatchObject({ action: "swap", kind: "evm" });
    expect(stake).toMatchObject({ venue: "stader", action: "stake", kind: "evm", requiresSimulation: true });
    expect(stake!.dependsOn).toEqual([swap!.id]);
    expect(stake!.params.amountInFromStep).toBe(swap!.id);
    expect(stake!.preconditions.some((p) => p.kind === "associated" && p.params.token === "0.0.834116")).toBe(true);
    expect(stake!.compensation.action).toBe("unwind");
  });

  it("SODAX stock leg is an asyncIntent step with no simulation, and the venue minimum applies", async () => {
    const w = mainnetWorld([weights([["spot:TSLA", 0.5]])]);
    const r = await planBasket({ ...inputFor("mainnet", 0, [{ factor: "Tesla", sign: 1, assets: ["TSLA"] }], {}, 100), stocksEligible: true }, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock, stocks: STOCKS_ON });
    assertPlanInvariants(r);
    expect(r.legs[0]).toMatchObject({ venue: "sodax", action: "swap", asset: "TSLA" });
    expect(r.plan.steps[0]).toMatchObject({ kind: "asyncIntent", venue: "sodax", requiresSimulation: false });
    expect(r.legs[0]!.exitRoute).toMatchObject({ venue: "sodax", assets: ["TSLA", "USDC"] });
    // $8 take -> $4 leg < $5 stock minimum
    const w2 = mainnetWorld([]);
    await expect(
      planBasket({ ...inputFor("mainnet", 0, [{ factor: "Tesla", sign: 1, assets: ["TSLA"] }], {}, 8), stocksEligible: true }, { llm: w2.llm, catalog: w2.catalog, venues: w2.venues, clock: w2.clock, stocks: STOCKS_ON }),
    ).rejects.toThrow(/below the venue minimum/);
  });

  it("models bridge in as an asyncIntent step that every leg waits for", async () => {
    const w = mainnetWorld([weights([["spot:HBAR", 0.4], ["spot:TSLA", 0.4]])]);
    const input = {
      ...inputFor("mainnet", 0, [{ factor: "mixed", sign: 1, assets: ["HBAR", "TSLA"] }], {}, 200),
      stocksEligible: true,
      bridgeIn: { chain: "0x2105.base", token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 },
    };
    const r = await planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock, stocks: STOCKS_ON });
    assertPlanInvariants(r);
    const bridge = r.plan.steps[0]!;
    expect(bridge).toMatchObject({ id: "bridge-in", kind: "asyncIntent", venue: "sodax", action: "bridgeIn", requiresSimulation: false });
    expect(bridge.legId).toBeUndefined();
    expect(bridge.dependsOn).toEqual([]);
    expect(bridge.preconditions[0]).toMatchObject({ kind: "custom" });
    const entrySteps = r.legs.map((l) => r.plan.steps.find((s) => s.id === l.stepIds[0])!);
    for (const s of entrySteps) expect(s.dependsOn).toContain("bridge-in");
    expect(bridge.usdValue).toBeCloseTo(r.legs.reduce((sum, l) => sum + l.amountUsd!, 0), 4);
    expect(r.legs.some((l) => l.venue === "sodax")).toBe(true);
  });

  it("bridge in needs SODAX and a USDC-funded take", async () => {
    const w = testnetWorld({ objects: [weights([["spot:HBAR", 0.4]])] });
    const input = { ...inputFor("testnet", 0, [{ factor: "HBAR", sign: 1, assets: ["HBAR"] }]), bridgeIn: { chain: "0x2105.base", token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" } };
    await expect(planBasket(input, { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock })).rejects.toThrow(/bridge-in needs SODAX/);
  });

  it("bridge in through LayerZero / CCIP / Axelar is an explicit request and must deliver the funding asset (SODAX stays the default)", async () => {
    const w = mainnetWorld([weights([["spot:HBAR", 0.4]]), weights([["spot:HBAR", 0.4]]), weights([["spot:HBAR", 0.4]])]);
    const base = inputFor("mainnet", 0, [{ factor: "HBAR", sign: 1, assets: ["HBAR"] }], {}, 200);
    const deps = { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock };
    const sender = "0x1111111111111111111111111111111111111111";
    // USDT0 is not the USDC funding asset: planning refuses instead of silently swapping or mis-sizing.
    await expect(planBasket({ ...base, bridgeIn: { chain: "ethereum", token: "0xdAC17F958D2ee523a2206206994597C13D831ec7", symbol: "USDT0", decimals: 6, via: "layerzero", sender } }, deps)).rejects.toThrow(
      /delivers USDT0, but the take is funded in USDC/,
    );
    // CCIP has no bridge-in at all: the adapter does not offer the action.
    await expect(planBasket({ ...base, bridgeIn: { chain: "ethereum", token: "0x", symbol: "USDC", via: "ccip", sender } }, deps)).rejects.toThrow(/bridge-in needs ccip/);
    // the source wallet is required for a transaction the user signs on the other chain
    await expect(planBasket({ ...base, bridgeIn: { chain: "ethereum", token: "0x", symbol: "USDC", via: "axelar" } }, deps)).rejects.toThrow(/needs bridgeIn\.sender/);
  });

  it("lending (SODAX money market) is the lender on mainnet where Bonzo is paused", async () => {
    const w = mainnetWorld([weights([["lendingYield:HBAR", 0.3]])]);
    const r = await planBasket(inputFor("mainnet", 2, [{ factor: "HBAR", sign: 1, assets: ["HBAR"] }]), { llm: w.llm, catalog: w.catalog, venues: w.venues, clock: w.clock });
    assertPlanInvariants(r);
    expect(r.legs[0]).toMatchObject({ venue: "sodax", action: "supply", asset: "HBAR" });
    expect(r.plan.steps.at(-1)).toMatchObject({ kind: "asyncIntent", venue: "sodax", action: "supply" });
  });
});
