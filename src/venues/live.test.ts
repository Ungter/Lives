// Read-only live checks (LIVE_READ=1): quotes against the real SaucerSwap contracts and a mirror-node simulation of the built calldata.
// Nothing here sends a transaction: only eth_call, /contracts/call (estimate) and mirror GETs.
import { describe, expect, it } from "vitest";
import { loadEnv } from "../config/env.js";
import { mirrorClientFor } from "../lib/mirror.js";
import { hederaIdToEvmAddress } from "../lib/rpc.js";
import { VenueRateLimitedError } from "./common.js";
import { createSaucerSwapV1Adapter } from "./saucerswap/v1.js";
import { createSaucerSwapV2Adapter } from "./saucerswap/v2.js";
import { createStaderAdapter } from "./stader/index.js";

const live = process.env.LIVE_READ === "1";

describe.skipIf(!live)("live (read-only): SaucerSwap quotes and calldata simulation", () => {
  const env = loadEnv();
  const HBAR = 100_000_000n;

  it("testnet V1: HBAR -> SAUCE and SAUCE -> USDC quotes, calldata simulates on the mirror node", async () => {
    const v1 = createSaucerSwapV1Adapter({ env });
    const q = await v1.quote({ network: "testnet", action: "swap", assetIn: "HBAR", assetOut: "SAUCE", amountIn: (10n * HBAR).toString(), slippageBps: 100 });
    console.info("testnet V1 HBAR->SAUCE", { out: q.amountOut, impactBps: q.priceImpactBps, route: q.route });
    expect(BigInt(q.amountOut)).toBeGreaterThan(0n);
    expect(q.route).toEqual(["HBAR", "SAUCE"]);
    const sauceUsdc = await v1.quote({ network: "testnet", action: "swap", assetIn: "SAUCE", assetOut: "USDC", amountIn: "1000000" });
    expect(BigInt(sauceUsdc.amountOut)).toBeGreaterThan(0n);

    const operator = env.HEDERA_TESTNET_OPERATOR_ID;
    if (!operator) return;
    const mirror = mirrorClientFor(env, "testnet");
    const account = (await mirror.getAccount(operator)).evm_address;
    expect(account).toBeTruthy();
    const tx = await v1.buildTx({ network: "testnet", action: "swap", account: account!, quote: q });
    const sim = await mirror.callContract({ from: account!, to: tx.target, data: tx.calldata, value: BigInt(tx.value), estimate: true });
    console.info("testnet V1 swapExactETHForTokens simulation", sim.ok ? { gas: String(sim.gasEstimate) } : sim);
    expect(sim.ok).toBe(true);
  }, 60_000);

  it("testnet V2: HBAR -> USDC quote picks a live fee tier, HBAR-in calldata simulates on the mirror node", async () => {
    const v2 = createSaucerSwapV2Adapter({ env });
    const q = await v2.quote({ network: "testnet", action: "swap", assetIn: "HBAR", assetOut: "USDC", amountIn: (10n * HBAR).toString(), slippageBps: 100 });
    console.info("testnet V2 HBAR->USDC", { out: q.amountOut, impactBps: q.priceImpactBps, fees: q.details?.fees });
    expect(BigInt(q.amountOut)).toBeGreaterThan(0n);

    const operator = env.HEDERA_TESTNET_OPERATOR_ID;
    if (!operator) return;
    const mirror = mirrorClientFor(env, "testnet");
    const account = (await mirror.getAccount(operator)).evm_address;
    const tx = await v2.buildTx({ network: "testnet", action: "swap", account: account!, quote: q });
    const sim = await mirror.callContract({ from: account!, to: tx.target, data: tx.calldata, value: BigInt(tx.value), estimate: true });
    console.info("testnet V2 multicall(exactInput, refundETH) simulation", sim.ok ? { gas: String(sim.gasEstimate) } : sim);
    expect(sim.ok).toBe(true);
  }, 60_000);

  it("testnet V2: exit route for SAUCE resolves live fee tiers", async () => {
    const v2 = createSaucerSwapV2Adapter({ env });
    const r = await v2.exitRoute({ asset: "SAUCE", action: "swap", venue: "saucerswap_v2" }, "testnet");
    console.info("testnet V2 SAUCE exit route", r.assets, r.path);
    expect(r.assets).toEqual(["SAUCE", "WHBAR", "USDC"]);
  }, 60_000);

  it("testnet planner end to end: real quotes through V1/V2, mocked model weights", async () => {
    const { getVenueAdapters } = await import("./index.js");
    const { getCatalog } = await import("../catalog/index.js");
    const { planBasket } = await import("../agent/planner/index.js");
    const { createMockLlm } = await import("../llm/index.js");
    const { ProfileSchema, ThesisSchema } = await import("../shared/schemas.js");
    const { makeTakeId } = await import("../shared/ids.js");
    const llm = createMockLlm({ objects: [{ legs: [{ id: "spot:HBAR", weight: 0.5, rationale: "core" }, { id: "spot:SAUCE", weight: 0.3, rationale: "beta" }], summary: "" }] });
    const result = await planBasket(
      {
        takeId: makeTakeId("live-read-test"),
        thesis: ThesisSchema.parse({
          direction: "long",
          exposures: [{ factor: "Hedera ecosystem", sign: 1, assets: ["HBAR", "SAUCE"] }],
          horizonDays: 7,
          confidence: 0.5,
          assumptions: ["ecosystem rallies"],
          killConditions: [{ kind: "drawdownBelow", bps: 1500 }],
        }),
        profile: ProfileSchema.parse({ riskDial: 0, caps: { maxPriceImpactBps: 1000 } }),
        riskDial: 0,
        network: "testnet",
        amountUsd: 20,
      },
      { llm, catalog: getCatalog("testnet"), venues: getVenueAdapters("testnet", { env }) },
    );
    console.info("testnet plan", result.legs.map((l) => ({ asset: l.asset, venue: l.venue, weight: l.weight, usd: l.amountUsd, exit: l.exitRoute?.assets })), result.diagnostics.rejected);
    expect(result.legs.length).toBeGreaterThan(0);
    expect(result.plan.steps.every((s) => s.requiresSimulation)).toBe(true);
  }, 120_000);

  it("mainnet V1: HBAR -> USDC quote (HBAR ~ USD price sanity)", async () => {
    const v1 = createSaucerSwapV1Adapter({ env });
    const q = await v1.quote({ network: "mainnet", action: "swap", assetIn: "HBAR", assetOut: "USDC", amountIn: (100n * HBAR).toString() });
    const usdcPerHbar = Number(q.amountOut) / 1e6 / 100;
    console.info("mainnet V1 HBAR->USDC", { usdcPerHbar, impactBps: q.priceImpactBps });
    expect(usdcPerHbar).toBeGreaterThan(0.001);
    expect(usdcPerHbar).toBeLessThan(10);
  }, 60_000);

  it("mainnet V2: quote works through the mirror-node fallback (Hashio blacklists the QuoterV2)", async () => {
    const v2 = createSaucerSwapV2Adapter({ env });
    try {
      const q = await v2.quote({ network: "mainnet", action: "swap", assetIn: "HBAR", assetOut: "USDC", amountIn: (100n * HBAR).toString() });
      console.info("mainnet V2 HBAR->USDC", { out: q.amountOut, fees: q.details?.fees, impactBps: q.priceImpactBps });
      expect(BigInt(q.amountOut)).toBeGreaterThan(0n);
    } catch (error) {
      // The public mirror node throttles /contracts/call (HTTP 429) and Hashio refuses the QuoterV2: an environment limit, not a defect.
      if (error instanceof VenueRateLimitedError) {
        console.warn("mainnet V2 quote skipped: public mirror node rate-limited");
        return;
      }
      throw error;
    }
  }, 90_000);

  it("mainnet Stader: exchange rate > 1 and staking not paused", async () => {
    const stader = createStaderAdapter({ env });
    const rate = (await stader.exchangeRate()) as number;
    console.info("mainnet HBARX rate", rate);
    expect(rate).toBeGreaterThan(1);
    expect(await stader.isStakePaused()).toBe(false);
    const q = await stader.quote({ network: "mainnet", action: "stake", assetIn: "HBAR", amountIn: (10n * HBAR).toString() });
    expect(BigInt(q.amountOut)).toBeLessThan(10n * HBAR);
    void hederaIdToEvmAddress;
  }, 60_000);
});
