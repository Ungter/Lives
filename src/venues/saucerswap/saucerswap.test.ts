import fc from "fast-check";
import { decodeFunctionData, getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { parseEnv } from "../../config/env.js";
import { createManualClock } from "../../lib/clock.js";
import { hederaIdToEvmAddress } from "../../lib/rpc.js";
import { NoRouteError, VenueError, applySlippage, priceImpactBps } from "../common.js";
import { createFakeChain, pool } from "../testing.js";
import { positionManagerAbi, v1RouterAbi, v2RouterAbi } from "./abis.js";
import { saucerSwapAddresses } from "./addresses.js";
import { decodeV1PackedPath, decodeV2Path, encodeV1PackedPath, encodeV2Path } from "./path.js";
import { createSaucerSwapV1Adapter } from "./v1.js";
import { createSaucerSwapV2Adapter, fullRangeTicks, sortTokens } from "./v2.js";

const env = parseEnv({});
const WHBAR = hederaIdToEvmAddress("0.0.15058");
const SAUCE = hederaIdToEvmAddress("0.0.1183558");
const USDC = hederaIdToEvmAddress("0.0.5449");
const ACCOUNT = "0x00000000000000000000000000000000b0b0b0b0";
const NOW_MS = 1_800_000_000_000;
const DEADLINE = BigInt(NOW_MS / 1000 + 1200);

// Reserves chosen so that 1 HBAR ~ 0.5668 SAUCE ~ 0.025 USDC like testnet at measurement time.
const HBAR = 10n ** 8n;
const v1Pools = [pool(WHBAR, SAUCE, 2_000_000n * HBAR, 1_133_000n * 10n ** 6n), pool(WHBAR, USDC, 2_000_000n * HBAR, 50_000n * 10n ** 6n)];
const v2Pools = [
  pool(WHBAR, USDC, 4_000_000n * HBAR, 100_000n * 10n ** 6n, 3000),
  pool(WHBAR, SAUCE, 4_000_000n * HBAR, 2_200_000n * 10n ** 6n, 3000),
  // shallow 0.05% pools at a better price: they win small trades and lose big ones (depth)
  pool(WHBAR, SAUCE, 100_000n * HBAR, 58_000n * 10n ** 6n, 500),
  pool(WHBAR, USDC, 50_000n * HBAR, 1_300n * 10n ** 6n, 500),
];

function setup() {
  const chain = createFakeChain({ network: "testnet", env, v1Pools, v2Pools, mintFeeTinycent: 5_000_000_000n });
  const clock = createManualClock(NOW_MS);
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ current_rate: { cent_equivalent: 1_000, hbar_equivalent: 20 } }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  const deps = { env, evmRead: chain.read, clock, fetchImpl };
  return { chain, clock, v1: createSaucerSwapV1Adapter(deps), v2: createSaucerSwapV2Adapter(deps) };
}

describe("path encoding", () => {
  it("V2 path is token | 3-byte fee | token, 43 bytes for one hop", () => {
    const path = encodeV2Path([WHBAR, USDC], [3000]);
    expect(path).toBe(`0x${WHBAR.slice(2).toLowerCase()}000bb8${USDC.slice(2).toLowerCase()}`);
    expect((path.length - 2) / 2).toBe(43);
    expect(encodeV2Path([WHBAR, USDC], [500]).slice(42, 48)).toBe("0001f4"); // docs example 0x0001F4
    expect(decodeV2Path(path)).toEqual({ tokens: [getAddress(WHBAR), getAddress(USDC)], fees: [3000] });
  });

  it("V2 multi-hop path has 20+3+20+3+20 bytes", () => {
    const path = encodeV2Path([SAUCE, WHBAR, USDC], [1500, 3000]);
    expect((path.length - 2) / 2).toBe(66);
    expect(decodeV2Path(path).fees).toEqual([1500, 3000]);
  });

  it("rejects mismatched or invalid fees and malformed paths", () => {
    expect(() => encodeV2Path([WHBAR, USDC], [])).toThrow();
    expect(() => encodeV2Path([WHBAR, USDC, SAUCE], [3000])).toThrow();
    expect(() => encodeV2Path([WHBAR, USDC], [0])).toThrow();
    expect(() => encodeV2Path([WHBAR], [])).toThrow();
    expect(() => decodeV2Path("0x1234")).toThrow();
  });

  it("round-trips any token/fee sequence (property)", () => {
    const addr = fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => getAddress(`0x${Buffer.from(b).toString("hex")}`));
    fc.assert(
      fc.property(fc.array(addr, { minLength: 2, maxLength: 5 }), fc.array(fc.integer({ min: 1, max: 0xffffff }), { minLength: 4, maxLength: 4 }), (tokens, feePool) => {
        const fees = feePool.slice(0, tokens.length - 1);
        const decoded = decodeV2Path(encodeV2Path(tokens, fees));
        expect(decoded.tokens).toEqual(tokens);
        expect(decoded.fees).toEqual(fees);
      }),
    );
  });

  it("V1 packed path concatenates 20-byte addresses", () => {
    const path = encodeV1PackedPath([WHBAR, USDC]);
    expect((path.length - 2) / 2).toBe(40);
    expect(decodeV1PackedPath(path)).toEqual([getAddress(WHBAR), getAddress(USDC)]);
  });
});

describe("math helpers", () => {
  it("applySlippage floors and validates", () => {
    expect(applySlippage(1_000_000n, 100)).toBe(990_000n);
    expect(applySlippage(999n, 50)).toBe(994n);
    expect(applySlippage(5n, 0)).toBe(5n);
    expect(() => applySlippage(1n, 10_001)).toThrow();
  });

  it("price impact is zero at the reference rate, grows with size and never goes negative", () => {
    expect(priceImpactBps(1000n, 1000n, 10n, 10n)).toBe(0);
    expect(priceImpactBps(1000n, 900n, 10n, 10n)).toBeCloseTo(1000, 0); // 10%
    expect(priceImpactBps(1000n, 1100n, 10n, 10n)).toBe(0);
    expect(priceImpactBps(1000n, 900n, 10n, 0n)).toBe(0);
  });
});

describe("SaucerSwap V1 adapter", () => {
  it("quotes HBAR -> SAUCE through WHBAR with min out from slippage and a price impact", async () => {
    const { v1 } = setup();
    const amountIn = 1_000n * HBAR;
    const q = await v1.quote({ network: "testnet", action: "swap", assetIn: "HBAR", assetOut: "SAUCE", amountIn: amountIn.toString(), slippageBps: 50 });
    expect(q.venue).toBe("saucerswap_v1");
    expect(q.route).toEqual(["HBAR", "SAUCE"]);
    expect(q.details).toMatchObject({ native: "in", slippageBps: 50 });
    // independent constant-product check: 0.3% fee
    const inFee = amountIn * 9970n;
    const expected = (inFee * (1_133_000n * 10n ** 6n)) / (2_000_000n * HBAR * 10_000n + inFee);
    expect(BigInt(q.amountOut)).toBe(expected);
    expect(BigInt(q.minAmountOut)).toBe(applySlippage(expected, 50));
    expect(q.priceImpactBps).toBeGreaterThan(0);
    expect(q.priceImpactBps).toBeLessThan(10);
    expect(q.expiresAt).toBe(NOW_MS + 30_000);
  });

  it("price impact grows with trade size", async () => {
    const { v1 } = setup();
    const small = await v1.quote({ network: "testnet", action: "swap", assetIn: "HBAR", assetOut: "SAUCE", amountIn: (100n * HBAR).toString() });
    const big = await v1.quote({ network: "testnet", action: "swap", assetIn: "HBAR", assetOut: "SAUCE", amountIn: (200_000n * HBAR).toString() });
    expect(big.priceImpactBps).toBeGreaterThan(small.priceImpactBps * 10);
    expect(big.priceImpactBps).toBeGreaterThan(500);
  });

  it("falls back to a WHBAR hop when there is no direct pool", async () => {
    const { v1 } = setup();
    const q = await v1.quote({ network: "testnet", action: "swap", assetIn: "SAUCE", assetOut: "USDC", amountIn: (1_000n * 10n ** 6n).toString() });
    expect(q.route).toEqual(["SAUCE", "WHBAR", "USDC"]);
    expect(BigInt(q.amountOut)).toBeGreaterThan(0n);
  });

  it("rejects no route, same asset, wrap, unknown or unsupported assets and actions", async () => {
    const { v1 } = setup();
    const base = { network: "testnet" as const, action: "swap", amountIn: "100000000" };
    const empty = createSaucerSwapV1Adapter({ env, evmRead: createFakeChain({ network: "testnet", env }).read });
    await expect(empty.quote({ ...base, assetIn: "SAUCE", assetOut: "USDC" })).rejects.toBeInstanceOf(NoRouteError);
    await expect(v1.quote({ ...base, assetIn: "HBAR", assetOut: "HBAR" })).rejects.toMatchObject({ code: "same_asset" });
    await expect(v1.quote({ ...base, assetIn: "HBAR", assetOut: "WHBAR" })).rejects.toMatchObject({ code: "same_asset" });
    await expect(v1.quote({ ...base, assetIn: "HBAR", assetOut: "DOGE" })).rejects.toMatchObject({ code: "unknown_asset" });
    await expect(v1.quote({ ...base, assetIn: "HBAR", assetOut: "TSLA" })).rejects.toBeInstanceOf(VenueError);
    await expect(v1.quote({ ...base, action: "stake", assetIn: "HBAR", assetOut: "SAUCE" })).rejects.toMatchObject({ code: "unsupported_action" });
    await expect(v1.quote({ ...base, assetIn: "HBAR" })).rejects.toMatchObject({ code: "bad_request" });
  });

  async function built(overrides: { assetIn: string; assetOut: string; amountIn: bigint; params?: Record<string, string | number | boolean> }) {
    const { v1 } = setup();
    const quote = await v1.quote({ network: "testnet", action: "swap", assetIn: overrides.assetIn, assetOut: overrides.assetOut, amountIn: overrides.amountIn.toString(), slippageBps: 100 });
    const tx = await v1.buildTx({ network: "testnet", action: "swap", account: ACCOUNT, quote, ...(overrides.params ? { params: overrides.params } : {}) });
    return { quote, tx };
  }

  it("HBAR in: swapExactETHForTokens with WHBAR first in the path, value in tinybars, deadline now+20min", async () => {
    const { quote, tx } = await built({ assetIn: "HBAR", assetOut: "SAUCE", amountIn: 25n * HBAR });
    expect(tx.target.toLowerCase()).toBe(hederaIdToEvmAddress("0.0.19264").toLowerCase());
    expect(tx.value).toBe((25n * HBAR).toString());
    const d = decodeFunctionData({ abi: v1RouterAbi, data: tx.calldata as Address });
    expect(d.functionName).toBe("swapExactETHForTokens");
    const [amountOutMin, path, to, deadline] = d.args as readonly [bigint, readonly Address[], Address, bigint];
    expect(amountOutMin).toBe(BigInt(quote.minAmountOut));
    expect(path.map((p) => p.toLowerCase())).toEqual([WHBAR.toLowerCase(), SAUCE.toLowerCase()]);
    expect(to.toLowerCase()).toBe(ACCOUNT);
    expect(deadline).toBe(DEADLINE);
  });

  it("HBAR out: swapExactTokensForETH, no value", async () => {
    const { quote, tx } = await built({ assetIn: "SAUCE", assetOut: "HBAR", amountIn: 500n * 10n ** 6n });
    expect(tx.value).toBe("0");
    const d = decodeFunctionData({ abi: v1RouterAbi, data: tx.calldata as Address });
    expect(d.functionName).toBe("swapExactTokensForETH");
    const [amountIn, amountOutMin, path] = d.args as unknown as readonly [bigint, bigint, readonly Address[]];
    expect(amountIn).toBe(500n * 10n ** 6n);
    expect(amountOutMin).toBe(BigInt(quote.minAmountOut));
    expect(path.at(-1)!.toLowerCase()).toBe(WHBAR.toLowerCase());
  });

  it("token -> token and fee-on-transfer variants; explicit deadline wins", async () => {
    const plain = await built({ assetIn: "SAUCE", assetOut: "USDC", amountIn: 1_000n * 10n ** 6n, params: { deadline: 1_900_000_000 } });
    const d = decodeFunctionData({ abi: v1RouterAbi, data: plain.tx.calldata as Address });
    expect(d.functionName).toBe("swapExactTokensForTokens");
    expect((d.args as readonly unknown[])[4]).toBe(1_900_000_000n);
    expect(((d.args as readonly unknown[])[2] as readonly string[]).length).toBe(3); // SAUCE, WHBAR, USDC
    const fee = await built({ assetIn: "SAUCE", assetOut: "USDC", amountIn: 1_000n * 10n ** 6n, params: { feeOnTransfer: true } });
    expect(decodeFunctionData({ abi: v1RouterAbi, data: fee.tx.calldata as Address }).functionName).toBe("swapExactTokensForTokensSupportingFeeOnTransferTokens");
    const hbarFee = await built({ assetIn: "HBAR", assetOut: "SAUCE", amountIn: HBAR, params: { feeOnTransfer: true } });
    expect(decodeFunctionData({ abi: v1RouterAbi, data: hbarFee.tx.calldata as Address }).functionName).toBe("swapExactETHForTokensSupportingFeeOnTransferTokens");
  });

  it("buildTx needs a V1 quote", async () => {
    const { v1, v2 } = setup();
    await expect(v1.buildTx({ network: "testnet", action: "swap", account: ACCOUNT })).rejects.toMatchObject({ code: "bad_request" });
    const q2 = await v2.quote({ network: "testnet", action: "swap", assetIn: "HBAR", assetOut: "USDC", amountIn: HBAR.toString() });
    await expect(v1.buildTx({ network: "testnet", action: "swap", account: ACCOUNT, quote: q2 })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("exit routes: HBAR direct to USDC, SAUCE through WHBAR, USDC is cash", async () => {
    const { v1 } = setup();
    const hbar = await v1.exitRoute({ asset: "HBAR", action: "swap", venue: "saucerswap_v1" }, "testnet");
    expect(hbar.assets).toEqual(["HBAR", "USDC"]);
    expect(decodeV1PackedPath(hbar.path!).map((a) => a.toLowerCase())).toEqual([WHBAR.toLowerCase(), USDC.toLowerCase()]);
    expect(hbar.adapter?.toLowerCase()).toBe(saucerSwapAddresses(env, "testnet").v1Router.toLowerCase());
    const sauce = await v1.exitRoute({ asset: "SAUCE", action: "swap", venue: "saucerswap_v1" }, "testnet");
    expect(sauce.assets).toEqual(["SAUCE", "WHBAR", "USDC"]);
    expect(sauce.maxSlippageBps).toBeGreaterThan(0);
    const usdc = await v1.exitRoute({ asset: "USDC", action: "swap", venue: "saucerswap_v1" }, "testnet");
    expect(usdc).toMatchObject({ assets: ["USDC"], maxSlippageBps: 0 });
    expect(usdc.path).toBeUndefined();
  });
});

describe("SaucerSwap V2 adapter", () => {
  it("picks the best fee tier of the direct pool", async () => {
    const { v2 } = setup();
    const q = await v2.quote({ network: "testnet", action: "swap", assetIn: "HBAR", assetOut: "SAUCE", amountIn: (100n * HBAR).toString() });
    expect(q.route).toEqual(["HBAR", "SAUCE"]);
    expect(q.details?.fees).toEqual([500]); // shallow 0.05% pool at a better price wins for a small trade
    const big = await v2.quote({ network: "testnet", action: "swap", assetIn: "HBAR", assetOut: "SAUCE", amountIn: (300_000n * HBAR).toString() });
    expect(big.details?.fees).toEqual([3000]); // ... and loses once the trade moves its price
  });

  it("routes through WHBAR with a per-hop fee when no direct pool exists, and the amount matches the composed path", async () => {
    const { v2 } = setup();
    const q = await v2.quote({ network: "testnet", action: "swap", assetIn: "SAUCE", assetOut: "USDC", amountIn: (1_000n * 10n ** 6n).toString(), slippageBps: 30 });
    expect(q.route).toEqual(["SAUCE", "WHBAR", "USDC"]);
    expect(q.details?.fees).toHaveLength(2);
    expect(decodeV2Path(q.details!.path as `0x${string}`).tokens.map((t) => t.toLowerCase())).toEqual([SAUCE.toLowerCase(), WHBAR.toLowerCase(), USDC.toLowerCase()]);
    expect(BigInt(q.minAmountOut)).toBe(applySlippage(BigInt(q.amountOut), 30));
    expect(q.priceImpactBps).toBeGreaterThanOrEqual(0);
  });

  it("throws NoRouteError without a pool", async () => {
    const chain = createFakeChain({ network: "testnet", env, v2Pools: [] });
    const v2 = createSaucerSwapV2Adapter({ env, evmRead: chain.read });
    await expect(v2.quote({ network: "testnet", action: "swap", assetIn: "HBAR", assetOut: "USDC", amountIn: "100000000" })).rejects.toBeInstanceOf(NoRouteError);
  });

  async function v2Tx(assetIn: string, assetOut: string, amountIn: bigint) {
    const { v2 } = setup();
    const quote = await v2.quote({ network: "testnet", action: "swap", assetIn, assetOut, amountIn: amountIn.toString(), slippageBps: 100 });
    const tx = await v2.buildTx({ network: "testnet", action: "swap", account: ACCOUNT, quote });
    return { quote, tx, addrs: saucerSwapAddresses(env, "testnet") };
  }

  function decodeExactInput(calldata: string) {
    const d = decodeFunctionData({ abi: v2RouterAbi, data: calldata as Address });
    expect(d.functionName).toBe("exactInput");
    return (d.args as readonly [{ path: `0x${string}`; recipient: Address; deadline: bigint; amountIn: bigint; amountOutMinimum: bigint }])[0];
  }

  it("token -> token: a plain exactInput with the user as recipient", async () => {
    const { quote, tx, addrs } = await v2Tx("USDC", "SAUCE", 50n * 10n ** 6n);
    expect(tx.target.toLowerCase()).toBe(addrs.v2Router.toLowerCase());
    expect(tx.value).toBe("0");
    const p = decodeExactInput(tx.calldata);
    expect(p.recipient.toLowerCase()).toBe(ACCOUNT);
    expect(p.deadline).toBe(DEADLINE);
    expect(p.amountIn).toBe(50n * 10n ** 6n);
    expect(p.amountOutMinimum).toBe(BigInt(quote.minAmountOut));
    expect(p.path).toBe(encodeV2Path(decodeV2Path(p.path).tokens, decodeV2Path(p.path).fees));
  });

  it("HBAR in: multicall [exactInput(recipient = user), refundETH] with msg.value = amountIn (tinybars)", async () => {
    const { tx } = await v2Tx("HBAR", "USDC", 40n * HBAR);
    expect(tx.value).toBe((40n * HBAR).toString());
    const outer = decodeFunctionData({ abi: v2RouterAbi, data: tx.calldata as Address });
    expect(outer.functionName).toBe("multicall");
    const [inner] = outer.args as readonly [readonly `0x${string}`[]];
    expect(inner).toHaveLength(2);
    const p = decodeExactInput(inner[0]!);
    expect(p.recipient.toLowerCase()).toBe(ACCOUNT);
    expect(decodeV2Path(p.path).tokens[0]!.toLowerCase()).toBe(WHBAR.toLowerCase());
    expect(decodeFunctionData({ abi: v2RouterAbi, data: inner[1] as Address }).functionName).toBe("refundETH");
  });

  it("HBAR out: multicall [exactInput(recipient = router), unwrapWHBAR(minOut, user)]", async () => {
    const { quote, tx, addrs } = await v2Tx("USDC", "HBAR", 10n * 10n ** 6n);
    expect(tx.value).toBe("0");
    const outer = decodeFunctionData({ abi: v2RouterAbi, data: tx.calldata as Address });
    const [inner] = outer.args as readonly [readonly `0x${string}`[]];
    const p = decodeExactInput(inner[0]!);
    expect(p.recipient.toLowerCase()).toBe(addrs.v2Router.toLowerCase());
    expect(decodeV2Path(p.path).tokens.at(-1)!.toLowerCase()).toBe(WHBAR.toLowerCase());
    const unwrap = decodeFunctionData({ abi: v2RouterAbi, data: inner[1] as Address });
    expect(unwrap.functionName).toBe("unwrapWHBAR");
    expect((unwrap.args as readonly [bigint, Address])[0]).toBe(BigInt(quote.minAmountOut));
    expect((unwrap.args as readonly [bigint, Address])[1].toLowerCase()).toBe(ACCOUNT);
  });

  it("exit route probes live fee tiers and encodes the path", async () => {
    const { v2 } = setup();
    const r = await v2.exitRoute({ asset: "SAUCE", action: "swap", venue: "saucerswap_v2" }, "testnet");
    expect(r.assets).toEqual(["SAUCE", "WHBAR", "USDC"]);
    const decoded = decodeV2Path(r.path!);
    expect(decoded.tokens).toHaveLength(3);
    expect(decoded.fees).toEqual([3000, 500]); // SAUCE->WHBAR: deep 0.30% pool has the better price; WHBAR->USDC: the 0.05% pool wins at probe size
    const usdc = await v2.exitRoute({ asset: "USDC", action: "swap", venue: "saucerswap_v2" }, "testnet");
    expect(usdc.assets).toEqual(["USDC"]);
  });

  it("exit route falls back to the default tier when reads fail", async () => {
    const v2 = createSaucerSwapV2Adapter({
      env,
      evmRead: async () => {
        throw new Error("rpc down");
      },
    });
    const r = await v2.exitRoute({ asset: "HBAR", action: "swap", venue: "saucerswap_v2" }, "testnet");
    expect(decodeV2Path(r.path!).fees).toEqual([3000]);
  });

  describe("liquidity (mint)", () => {
    it("quotes a full-range position on a valid tick grid, tokens sorted by address", async () => {
      const { v2 } = setup();
      const q = await v2.quote({ network: "testnet", action: "addLiquidity", assetIn: "HBAR", assetOut: "USDC", amountIn: (200n * HBAR).toString(), slippageBps: 100, params: { fee: 3000 } });
      expect(q.action).toBe("addLiquidity");
      const d = q.details!;
      expect(d.fee).toBe(3000);
      expect(Math.abs((d.tickLower as number) % 60)).toBe(0);
      expect(d.tickUpper).toBe(-(d.tickLower as number));
      expect(d.tickUpper).toBeLessThanOrEqual(887_272);
      const [t0, t1] = sortTokens(WHBAR, USDC);
      expect((d.token0 as string).toLowerCase()).toBe(t0.toLowerCase());
      expect((d.token1 as string).toLowerCase()).toBe(t1.toLowerCase());
      expect(d.nativeSide).toBe("in");
      // mint fee: 5_000_000_000 tinycent at 1000 cents / 20 hbar => 50 cents/hbar... tinybar = tinycent * 20 / 1000, +10% buffer
      expect(d.mintFeeTinybar).toBe(((5_000_000_000n * 20n) / 1000n * 110n / 100n).toString());
      const amounts = [BigInt(d.amount0Desired as string), BigInt(d.amount1Desired as string)];
      expect(amounts).toContain(200n * HBAR);
      expect(BigInt(d.amount0Min as string)).toBe(applySlippage(amounts[0]!, 100));
    });

    it("mint calldata: multicall [mint, refundETH], value = HBAR amount + mint fee, recipient = account", async () => {
      const { v2, clock } = setup();
      void clock;
      const q = await v2.quote({ network: "testnet", action: "addLiquidity", assetIn: "HBAR", assetOut: "USDC", amountIn: (200n * HBAR).toString(), params: { fee: 3000 } });
      const tx = await v2.buildTx({ network: "testnet", action: "addLiquidity", account: ACCOUNT, quote: q });
      const addrs = saucerSwapAddresses(env, "testnet");
      expect(tx.target.toLowerCase()).toBe(addrs.positionManager.toLowerCase());
      expect(BigInt(tx.value)).toBe(200n * HBAR + BigInt(q.details!.mintFeeTinybar as string));
      const outer = decodeFunctionData({ abi: positionManagerAbi, data: tx.calldata as Address });
      expect(outer.functionName).toBe("multicall");
      const [inner] = outer.args as readonly [readonly `0x${string}`[]];
      const mint = decodeFunctionData({ abi: positionManagerAbi, data: inner[0] as Address });
      expect(mint.functionName).toBe("mint");
      const p = (mint.args as readonly [{ fee: number; recipient: Address; deadline: bigint; tickLower: number; tickUpper: number }])[0];
      expect(p.fee).toBe(3000);
      expect(p.recipient.toLowerCase()).toBe(ACCOUNT);
      expect(p.deadline).toBe(DEADLINE);
      expect(decodeFunctionData({ abi: positionManagerAbi, data: inner[1] as Address }).functionName).toBe("refundETH");
    });

    it("token/token LP sends only the mint fee as value; unknown fee needs an explicit param", async () => {
      const chain = createFakeChain({ network: "testnet", env, v2Pools });
      const failingFetch = (async () => new Response("nope", { status: 500 })) as typeof fetch;
      const v2 = createSaucerSwapV2Adapter({ env, evmRead: chain.read, fetchImpl: failingFetch, clock: createManualClock(NOW_MS) });
      const q = await v2.quote({ network: "testnet", action: "addLiquidity", assetIn: "USDC", assetOut: "WHBAR", amountIn: (1_000n * 10n ** 6n).toString(), params: { fee: 3000 } });
      expect(q.details?.mintFeeKnown).toBe(false);
      await expect(v2.buildTx({ network: "testnet", action: "addLiquidity", account: ACCOUNT, quote: q })).rejects.toMatchObject({ code: "mint_fee_unknown" });
      const tx = await v2.buildTx({ network: "testnet", action: "addLiquidity", account: ACCOUNT, quote: q, params: { mintFeeTinybar: "123" } });
      expect(tx.value).toBe("123");
    });

    it("rejects pools that do not exist and off-grid ticks", async () => {
      const { v2 } = setup();
      await expect(v2.quote({ network: "testnet", action: "addLiquidity", assetIn: "USDC", assetOut: "SAUCE", amountIn: "1000000" })).rejects.toBeInstanceOf(NoRouteError);
      await expect(
        v2.quote({ network: "testnet", action: "addLiquidity", assetIn: "HBAR", assetOut: "USDC", amountIn: HBAR.toString(), params: { fee: 3000, tickLower: -61, tickUpper: 60 } }),
      ).rejects.toMatchObject({ code: "bad_request" });
    });

    it("fullRangeTicks stays inside the tick bounds for every tier", () => {
      for (const fee of [500, 1500, 3000, 10000]) {
        const { tickLower, tickUpper } = fullRangeTicks(fee);
        expect(tickUpper).toBeLessThanOrEqual(887_272);
        expect(tickLower).toBe(-tickUpper);
      }
      expect(() => fullRangeTicks(123)).toThrow();
    });
  });
});

describe("addresses", () => {
  it("testnet matches handoff.md and honours env overrides", () => {
    const a = saucerSwapAddresses(env, "testnet");
    expect(a.ids).toMatchObject({ v1RouterId: "0.0.19264", v2RouterId: "0.0.1414040", quoterV2Id: "0.0.1390002", whbarTokenId: "0.0.15058" });
    const b = saucerSwapAddresses(parseEnv({ SAUCERSWAP_V1_ROUTER_TESTNET: "0.0.123" }), "testnet");
    expect(b.ids.v1RouterId).toBe("0.0.123");
    const m = saucerSwapAddresses(env, "mainnet");
    expect(m.ids).toMatchObject({ v1RouterId: "0.0.3045981", v2RouterId: "0.0.3949434", quoterV2Id: "0.0.3949424", whbarTokenId: "0.0.1456986" });
  });
});

