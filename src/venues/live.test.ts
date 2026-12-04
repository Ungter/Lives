// Read-only live checks (LIVE_READ=1): quotes against the real SaucerSwap contracts and a mirror-node simulation of the built calldata.
// Nothing here sends a transaction: only eth_call, /contracts/call (estimate) and mirror GETs.
import { describe, expect, it } from "vitest";
import { loadEnv } from "../config/env.js";
import { mirrorClientFor } from "../lib/mirror.js";
import { hederaIdToEvmAddress } from "../lib/rpc.js";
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
    const q = await v2.quote({ network: "mainnet", action: "swap", assetIn: "HBAR", assetOut: "USDC", amountIn: (100n * HBAR).toString() });
    console.info("mainnet V2 HBAR->USDC", { out: q.amountOut, fees: q.details?.fees, impactBps: q.priceImpactBps });
    expect(BigInt(q.amountOut)).toBeGreaterThan(0n);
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
