import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fakeAdapter, TAKE_ID } from "../executor/testkit.js";
import { fixtureCatalog } from "../policy/fixtures.js";
import { PlanSchema, type Network } from "../shared/schemas.js";
import { toolNameForStep } from "../router/index.js";
import type { VenueAdapter } from "../shared/ports.js";
import {
  ALLOWED_STEPS,
  MacroError,
  WRAP_STAKE_LP_MACRO,
  expandMacro,
  isAllowedStep,
  parseDefinition,
  resolveParams,
  type ExpandContext,
  type MacroDefinition,
} from "./index.js";

const venues = (): VenueAdapter[] => [fakeAdapter("saucerswap_v1"), fakeAdapter("saucerswap_v2"), fakeAdapter("stader", "evm", ["mainnet"])];

function quoteOutOf(adapters: readonly VenueAdapter[], network: Network): NonNullable<ExpandContext["quoteOut"]> {
  return async (r) => {
    const a = adapters.find((v) => v.id === r.venue)!;
    return BigInt((await a.quote({ network, action: r.action, assetIn: r.assetIn, assetOut: r.assetOut, amountIn: r.amountIn, slippageBps: r.slippageBps ?? 50 })).minAmountOut);
  };
}

const macro = (definition: MacroDefinition, id = "macro_abcdef012345") => ({ id, definition });

describe("definition validation", () => {
  const base = { name: "m", parameters: [{ name: "amount", type: "amount" }], steps: [{ key: "a", venue: "saucerswap_v1", action: "swap", assetIn: "USDC", assetOut: "SAUCE", amountIn: { $param: "amount" } }] };

  it("accepts a well-formed macro and the PROPOSAL example", () => {
    expect(parseDefinition(base).steps).toHaveLength(1);
    expect(WRAP_STAKE_LP_MACRO.steps.map((s) => `${s.venue}:${s.action}`)).toEqual(["saucerswap_v2:swap", "stader:stake", "saucerswap_v2:addLiquidity"]);
  });

  it.each([
    ["native transfers", { ...base, steps: [{ key: "a", venue: "hedera_core", action: "transfer", assetIn: "HBAR", amountIn: "1" }] }],
    ["an action the venue does not offer as a tool", { ...base, steps: [{ ...base.steps[0], venue: "saucerswap_v1", action: "bridge" }] }],
    ["a parameterised venue", { ...base, steps: [{ ...base.steps[0], venue: { $param: "amount" } }] }],
    ["a parameterised action", { ...base, steps: [{ ...base.steps[0], action: { $param: "amount" } }] }],
    ["an undeclared parameter", { ...base, steps: [{ ...base.steps[0], amountIn: { $param: "nope" } }] }],
    ["an amount parameter used as an asset", { ...base, steps: [{ ...base.steps[0], assetIn: { $param: "amount" } }] }],
    ["bps scaling of an asset", { ...base, parameters: [{ name: "a", type: "asset", allowed: ["USDC"] }], steps: [{ ...base.steps[0], assetIn: { $param: "a", bps: 5 }, amountIn: "1" }] }],
    ["a forward dependency", { ...base, steps: [{ ...base.steps[0], dependsOn: ["later"] }, { ...base.steps[0], key: "later" }] }],
    ["$stepOut without dependsOn", { ...base, steps: [base.steps[0], { ...base.steps[0], key: "b", amountIn: { $stepOut: "a" } }] }],
    ["a step without an amount", { ...base, steps: [{ key: "a", venue: "saucerswap_v1", action: "swap", assetIn: "USDC" }] }],
    ["an out-of-range default", { ...base, parameters: [{ name: "amount", type: "amount", min: "10", default: "5" }] }],
    ["unknown keys", { ...base, extra: 1 }],
  ])("refuses %s", (_label, def) => {
    expect(() => parseDefinition(def)).toThrow(MacroError);
  });

  it("the allowlist is exactly the router's venue tools without hedera_core", () => {
    expect(ALLOWED_STEPS.length).toBeGreaterThan(8);
    for (const s of ALLOWED_STEPS) expect(toolNameForStep(s.venue, s.action)).toBeDefined();
    expect(ALLOWED_STEPS.some((s) => s.venue === "hedera_core")).toBe(false);
    expect(isAllowedStep("hedera_core", "transfer")).toBe(false);
  });
});

describe("parameters", () => {
  const def = parseDefinition({
    name: "p",
    parameters: [
      { name: "amount", type: "amount", min: "100", max: "1000" },
      { name: "asset", type: "asset", allowed: ["USDC", "SAUCE"], default: "USDC" },
      { name: "slip", type: "bps", default: 50, max: 100 },
    ],
    steps: [{ key: "a", venue: "saucerswap_v1", action: "swap", assetIn: { $param: "asset" }, assetOut: "HBAR", amountIn: { $param: "amount" }, slippageBps: { $param: "slip" } }],
  });

  it("fills defaults, normalises numbers and enforces bounds", () => {
    expect(resolveParams(def, { amount: 500 })).toEqual({ amount: "500", asset: "USDC", slip: 50 });
    expect(() => resolveParams(def, {})).toThrow(/amount is required/);
    expect(() => resolveParams(def, { amount: "99" })).toThrow(/below the minimum/);
    expect(() => resolveParams(def, { amount: "1001" })).toThrow(/above the maximum/);
    expect(() => resolveParams(def, { amount: "0x10" })).toThrow(MacroError);
    expect(() => resolveParams(def, { amount: "500", asset: "WBTC" })).toThrow(/one of USDC, SAUCE/);
    expect(() => resolveParams(def, { amount: "500", slip: 101 })).toThrow(/above the maximum/);
    expect(() => resolveParams(def, { amount: "500", venue: "stader" })).toThrow(/unknown parameter venue/);
  });
});

describe("example macro: wrap HBAR -> stake HBARX -> LP HBARX/HBAR", () => {
  const adapters = venues();
  const ctx = (over: Partial<ExpandContext> = {}): ExpandContext => ({
    takeId: TAKE_ID,
    network: "mainnet",
    catalog: fixtureCatalog("mainnet"),
    notionalUsd: 100,
    quoteOut: quoteOutOf(adapters, "mainnet"),
    ...over,
  });

  it("expands to a valid three-step plan on mocked venues, chaining the HBARX amount from the stake quote", async () => {
    const plan = await expandMacro(macro(WRAP_STAKE_LP_MACRO), { amount: "1000000000" }, ctx({ invocationId: "inv_test01" }));
    expect(PlanSchema.safeParse(plan).success).toBe(true);
    expect(plan.notionalUsd).toBe(100);
    expect(plan.steps.map((s) => [s.venue, s.action])).toEqual([
      ["saucerswap_v2", "swap"],
      ["stader", "stake"],
      ["saucerswap_v2", "addLiquidity"],
    ]);
    expect(plan.steps.map((s) => s.params)).toEqual([
      { assetIn: "HBAR", assetOut: "WHBAR", amountIn: "500000000", slippageBps: 50, needsQuote: true },
      { assetIn: "HBAR", assetOut: "HBARX", amountIn: "500000000", needsQuote: true },
      { assetIn: "HBARX", assetOut: "WHBAR", amountIn: "497500000", slippageBps: 50, needsQuote: true },
    ]);
    expect(plan.steps.map((s) => s.dependsOn)).toEqual([[], [plan.steps[0]!.id], [plan.steps[1]!.id]]);
    expect(plan.steps.map((s) => s.usdValue)).toEqual([50, 50, 50]);
    expect(plan.steps.every((s) => s.idempotencyKey === `${TAKE_ID}:${s.id}` && s.id.endsWith(":inv_test01"))).toBe(true);
  });

  it("is refused where Stader does not exist (testnet) and without a quote source for the chained amount", async () => {
    await expect(expandMacro(macro(WRAP_STAKE_LP_MACRO), { amount: "1000000000" }, ctx({ network: "testnet", catalog: undefined }))).rejects.toMatchObject({ code: "unavailable" });
    await expect(expandMacro(macro(WRAP_STAKE_LP_MACRO), { amount: "1000000000" }, ctx({ quoteOut: undefined }))).rejects.toMatchObject({ code: "unavailable" });
  });

  it("enforces the amount floor and the slippage cap", async () => {
    await expect(expandMacro(macro(WRAP_STAKE_LP_MACRO), { amount: "99999999" }, ctx())).rejects.toMatchObject({ code: "invalid_params" });
    await expect(expandMacro(macro(WRAP_STAKE_LP_MACRO), { amount: "1000000000", slippageBps: 301 }, ctx())).rejects.toMatchObject({ code: "invalid_params" });
  });

  it("the oracle value wins over the notional share; without either the policy value stays unset", async () => {
    const priced = await expandMacro(macro(WRAP_STAKE_LP_MACRO), { amount: "1000000000" }, ctx({ usdOf: async (a) => (a === "HBAR" ? 7 : 3) }));
    expect(priced.steps.map((s) => s.usdValue)).toEqual([7, 7, 3]);
    const bare = await expandMacro(macro(WRAP_STAKE_LP_MACRO), { amount: "1000000000" }, ctx({ notionalUsd: undefined }));
    expect(bare.steps.every((s) => s.usdValue === undefined)).toBe(true);
  });
});

describe("properties", () => {
  const adapters = venues();
  const swapMacro = parseDefinition({
    name: "swap and back",
    parameters: [
      { name: "amount", type: "amount", min: "1", max: "1000000000000" },
      { name: "asset", type: "asset", allowed: ["USDC", "SAUCE"] },
      { name: "slip", type: "bps", max: 500 },
    ],
    steps: [
      { key: "a", venue: "saucerswap_v1", action: "swap", assetIn: { $param: "asset" }, assetOut: "HBAR", amountIn: { $param: "amount", bps: 2500 }, slippageBps: { $param: "slip" }, usdShareBps: 5000 },
      { key: "b", venue: "saucerswap_v2", action: "swap", dependsOn: ["a"], assetIn: "HBAR", assetOut: { $param: "asset" }, amountIn: { $param: "amount", bps: 2500 }, usdShareBps: 5000 },
    ],
  });
  const ctx = (over: Partial<ExpandContext> = {}): ExpandContext => ({ takeId: TAKE_ID, network: "testnet", catalog: fixtureCatalog("testnet"), notionalUsd: 10, quoteOut: quoteOutOf(adapters, "testnet"), ...over });

  it("parameter substitution never changes a step's venue/action and never leaves the declared asset allowlist", async () => {
    const asset = fc.oneof(fc.constantFrom("USDC", "SAUCE", "HBAR", "WHBAR"), fc.string({ maxLength: 40 }), fc.constantFrom("usdc", "USDC ", "../USDC", "USDC\u0000", "__proto__"));
    const amount = fc.oneof(fc.bigInt({ min: 0n, max: 10n ** 15n }).map(String), fc.string({ maxLength: 20 }), fc.integer({ min: -5, max: 2 ** 31 }));
    await fc.assert(
      fc.asyncProperty(asset, amount, fc.integer({ min: -10, max: 11_000 }), async (a, n, slip) => {
        try {
          const plan = await expandMacro(macro(swapMacro), { asset: a, amount: n, slip }, ctx());
          expect(["USDC", "SAUCE"]).toContain(a);
          expect(plan.steps.map((s) => `${s.venue}:${s.action}`)).toEqual(["saucerswap_v1:swap", "saucerswap_v2:swap"]);
          for (const s of plan.steps) {
            expect(isAllowedStep(s.venue, s.action)).toBe(true);
            expect([s.params.assetIn, s.params.assetOut].filter((x) => x !== "HBAR")).toEqual([a]);
            expect(BigInt(String(s.params.amountIn))).toBeLessThanOrEqual((BigInt(n) * 2500n) / 10_000n);
          }
          expect(plan.steps[0]!.params.slippageBps).toBeLessThanOrEqual(500);
        } catch (err) {
          expect(err).toBeInstanceOf(MacroError);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("arbitrary macros over the allowlist expand only to their own venue/action sequence", async () => {
    const step = fc.record({ pick: fc.constantFrom(...ALLOWED_STEPS), asset: fc.constantFrom("USDC", "SAUCE", "HBAR"), bps: fc.integer({ min: 1, max: 40_000 }) });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), fc.bigInt({ min: 1n, max: 10n ** 12n }), async (steps, amount) => {
        const def = parseDefinition({
          name: "random",
          parameters: [{ name: "amount", type: "amount" }],
          steps: steps.map((s, i) => ({ key: `s${i}`, venue: s.pick.venue, action: s.pick.action, assetIn: s.asset, assetOut: "USDC", amountIn: { $param: "amount", bps: s.bps } })),
        });
        let plan;
        try {
          plan = await expandMacro(macro(def), { amount: amount.toString() }, { takeId: TAKE_ID, network: "mainnet", notionalUsd: 5 });
        } catch (err) {
          expect(err).toBeInstanceOf(MacroError); // unavailable venue on this network, or an amount that scales to zero
          return;
        }
        expect(plan.steps.map((s) => `${s.venue}:${s.action}`)).toEqual(steps.map((s) => `${s.pick.venue}:${s.pick.action}`));
        for (const s of plan.steps) expect(toolNameForStep(s.venue, s.action)).toBeDefined();
      }),
      { numRuns: 150 },
    );
  });

  it("definitions outside the allowlist are always refused", () => {
    const outside = [
      { venue: "hedera_core", action: "transfer" },
      { venue: "hedera_core", action: "associate" },
      { venue: "saucerswap_v1", action: "bridge" },
      { venue: "stader", action: "swap" },
      { venue: "bonzo", action: "flash" },
    ];
    fc.assert(
      fc.property(fc.constantFrom(...outside), fc.string({ maxLength: 12 }), (o, junk) => {
        expect(() => parseDefinition({ name: "x", parameters: [], steps: [{ key: "a", ...o, assetIn: "USDC", amountIn: "1", note: junk }] })).toThrow(MacroError);
        expect(() => parseDefinition({ name: "x", parameters: [], steps: [{ key: "a", ...o, assetIn: "USDC", amountIn: "1" }] })).toThrow(MacroError);
      }),
    );
  });

  it("idempotency keys are unique per invocation, stable for a retry of the same invocation, and per take", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 12 }), fc.bigInt({ min: 1000n, max: 10n ** 9n }), async (invocations, amount) => {
        const params = { asset: "USDC", amount: amount.toString(), slip: 10 };
        const plans = await Promise.all(Array.from({ length: invocations }, () => expandMacro(macro(swapMacro), params, ctx())));
        const keys = plans.flatMap((p) => p.steps.map((s) => s.idempotencyKey));
        expect(new Set(keys).size).toBe(keys.length);
        expect(new Set(plans.flatMap((p) => p.steps.map((s) => s.id))).size).toBe(keys.length);

        const a = await expandMacro(macro(swapMacro), params, ctx({ invocationId: "inv_retry" }));
        const b = await expandMacro(macro(swapMacro), params, ctx({ invocationId: "inv_retry" }));
        expect(b.steps.map((s) => s.idempotencyKey)).toEqual(a.steps.map((s) => s.idempotencyKey));
        const other = await expandMacro(macro(swapMacro), params, ctx({ invocationId: "inv_retry", takeId: `0x${"cd".repeat(32)}` }));
        expect(other.steps.some((s, i) => s.idempotencyKey === a.steps[i]!.idempotencyKey)).toBe(false);
      }),
      { numRuns: 40 },
    );
  });

  it("a macro id that differs does not share keys either", async () => {
    const params = { asset: "USDC", amount: "1000", slip: 10 };
    const a = await expandMacro(macro(swapMacro, "macro_aaaaaaaaaaaa"), params, ctx({ invocationId: "inv_same" }));
    const b = await expandMacro(macro(swapMacro, "macro_bbbbbbbbbbbb"), params, ctx({ invocationId: "inv_same" }));
    expect(new Set([...a.steps, ...b.steps].map((s) => s.idempotencyKey)).size).toBe(4);
  });
});
