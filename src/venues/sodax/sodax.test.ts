import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../../config/env.js";
import { createManualClock } from "../../lib/clock.js";
import type { BuildTxRequest } from "../../shared/schemas.js";
import { LiveTxDisabledError, NoRouteError, VenueError, VenueUnavailableError } from "../common.js";
import { SODAX_HEDERA_CHAIN, createSdkSodaxGateway, createSodaxAdapter, remoteLabel, rescale, sodaxTokenAddress, type SodaxGateway } from "./index.js";
import { mapSolverStatus } from "./gateway.js";
import { getCatalog } from "../../catalog/index.js";

const ACCOUNT = "0x00000000000000000000000000000000b0b0b0b0";
const USDC_ADDR = "0x000000000000000000000000000000000006f89a";
const TSLA_ADDR = "0x0000000000000000000000000000000000a567e2";

interface QuoteCall {
  srcChain: string;
  dstChain: string;
  srcToken: string;
  dstToken: string;
  amount: bigint;
}

/** Solver stub: output = amount * rateNum / rateDen, minus a quadratic impact so bigger trades get worse prices. */
function fakeGateway(overrides: Partial<SodaxGateway> = {}): SodaxGateway & { quotes: QuoteCall[]; submitted: BuildTxRequest[] } {
  const quotes: QuoteCall[] = [];
  const submitted: BuildTxRequest[] = [];
  return {
    quotes,
    submitted,
    async getSwapQuote(input) {
      quotes.push(input);
      if (input.amount < 1_000n) throw new VenueError("sodax", "quote_failed", "amount below the solver minimum");
      const gross = (input.amount * 2n) / 1000n;
      const impact = (input.amount * gross) / 10n ** 12n;
      return gross - impact;
    },
    async submit(request) {
      submitted.push(request);
      return { intentId: "0xintent" };
    },
    async status() {
      return { state: "pending" };
    },
    ...overrides,
  };
}

function adapter(opts: { live?: boolean; gateway?: SodaxGateway } = {}) {
  const env = parseEnv(opts.live ? { LIVE_TX: "1" } : {});
  const gateway = opts.gateway ?? fakeGateway();
  return { adapter: createSodaxAdapter({ env, sodax: gateway, clock: createManualClock(1_800_000_000_000) }), gateway: gateway as ReturnType<typeof fakeGateway> };
}

describe("SODAX adapter", () => {
  it("declares mainnet + asyncIntent and exposes the full action list", () => {
    const { adapter: a } = adapter();
    expect(a.networks).toEqual(["mainnet"]);
    expect(a.executionKind).toBe("asyncIntent");
    expect(a.actions).toEqual(["swap", "bridgeIn", "bridgeOut", "supply", "borrow", "repay", "withdraw"]);
    expect(a.intent).toBeDefined();
  });

  it("is unavailable on testnet for every entry point", async () => {
    const { adapter: a } = adapter();
    await expect(a.quote({ network: "testnet", action: "swap", assetIn: "HBAR", assetOut: "USDC", amountIn: "1000000" })).rejects.toBeInstanceOf(VenueUnavailableError);
    await expect(a.buildTx({ network: "testnet", action: "swap", account: ACCOUNT })).rejects.toBeInstanceOf(VenueUnavailableError);
    await expect(a.exitRoute({ asset: "TSLA", action: "swap", venue: "sodax" }, "testnet")).rejects.toBeInstanceOf(VenueUnavailableError);
    await expect(a.intent!.submit({ network: "testnet", action: "swap", account: ACCOUNT })).rejects.toBeInstanceOf(VenueUnavailableError);
  });

  it("quotes a Hedera swap through the solver with the SODAX token addresses and a price impact", async () => {
    const { adapter: a, gateway } = adapter();
    const q = await a.quote({ network: "mainnet", action: "swap", assetIn: "USDC", assetOut: "TSLA", amountIn: "200000000", slippageBps: 100 });
    expect(gateway.quotes[0]).toMatchObject({ srcChain: SODAX_HEDERA_CHAIN, dstChain: SODAX_HEDERA_CHAIN, srcToken: USDC_ADDR, dstToken: TSLA_ADDR, amount: 200_000_000n });
    expect(q).toMatchObject({ venue: "sodax", action: "swap", route: ["USDC", "TSLA"] });
    expect(q.details).toMatchObject({ executionKind: "asyncIntent", srcChain: "hedera", dstChain: "hedera" });
    expect(BigInt(q.minAmountOut)).toBe((BigInt(q.amountOut) * 9900n) / 10_000n);
    expect(q.priceImpactBps).toBeGreaterThan(0);
  });

  it("uses the zero address for native HBAR", async () => {
    const { adapter: a, gateway } = adapter();
    await a.quote({ network: "mainnet", action: "swap", assetIn: "HBAR", assetOut: "USDC", amountIn: "5000000000" });
    expect(gateway.quotes[0]!.srcToken).toBe("0x0000000000000000000000000000000000000000");
    const hbar = getCatalog("mainnet").assets.find((x) => x.id === "HBAR")!;
    expect(sodaxTokenAddress(hbar)).toBe("0x0000000000000000000000000000000000000000");
  });

  it("supports cross-network swaps to an explicit destination token", async () => {
    const { adapter: a, gateway } = adapter();
    const q = await a.quote({
      network: "mainnet",
      action: "swap",
      assetIn: "USDC",
      amountIn: "100000000",
      params: { dstChain: "0x2105.base", dstToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", dstSymbol: "USDC" },
    });
    expect(gateway.quotes[0]).toMatchObject({ dstChain: "0x2105.base", dstToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" });
    expect(q.assetOut).toBe("USDC.0x2105.base");
    await expect(a.quote({ network: "mainnet", action: "swap", assetIn: "USDC", amountIn: "1000000", params: { dstChain: "0x2105.base" } })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("maps solver failures to NoRouteError and rejects off-catalog or non-SODAX assets", async () => {
    const { adapter: a } = adapter();
    await expect(a.quote({ network: "mainnet", action: "swap", assetIn: "USDC", assetOut: "TSLA", amountIn: "10" })).rejects.toBeInstanceOf(NoRouteError);
    await expect(a.quote({ network: "mainnet", action: "swap", assetIn: "USDC", assetOut: "SAUCE", amountIn: "10000000" })).rejects.toMatchObject({ code: "unsupported_asset" });
    await expect(a.quote({ network: "mainnet", action: "swap", assetIn: "USDC", assetOut: "USDC", amountIn: "10000000" })).rejects.toMatchObject({ code: "same_asset" });
    await expect(a.quote({ network: "mainnet", action: "swap", assetIn: "USDC", amountIn: "10000000" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(a.quote({ network: "mainnet", action: "teleport", assetIn: "USDC", amountIn: "10000000" })).rejects.toMatchObject({ code: "unsupported_action" });
  });

  it("models bridge in/out as 1:1 asyncIntent quotes with decimal rescaling", async () => {
    const { adapter: a } = adapter();
    const bridgeIn = await a.quote({
      network: "mainnet",
      action: "bridgeIn",
      assetIn: "USDC",
      amountIn: (10n * 10n ** 18n).toString(),
      params: { srcChain: "0x38.bsc", srcToken: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", remoteDecimals: 18, remoteSymbol: "USDC" },
    });
    expect(BigInt(bridgeIn.amountOut)).toBe(10n * 10n ** 6n);
    expect(bridgeIn.route).toEqual(["USDC.0x38.bsc", "USDC"]);
    expect(bridgeIn.details).toMatchObject({ srcChain: "0x38.bsc", dstChain: "hedera", bridgeFeeVerified: false });
    const bridgeOut = await a.quote({
      network: "mainnet",
      action: "bridgeOut",
      assetIn: "USDC",
      amountIn: (10n * 10n ** 6n).toString(),
      params: { dstChain: "0x2105.base", dstToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", remoteSymbol: "USDC" },
    });
    expect(bridgeOut.amountOut).toBe((10n * 10n ** 6n).toString());
    expect(bridgeOut.route).toEqual(["USDC", "USDC.0x2105.base"]);
    await expect(a.quote({ network: "mainnet", action: "bridgeIn", assetIn: "USDC", amountIn: "1" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(a.quote({ network: "mainnet", action: "bridgeIn", assetIn: "USDC", amountIn: "1", params: { srcChain: "hedera", srcToken: "0x1" } })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("quotes money-market supply, borrow, repay and withdraw 1:1", async () => {
    const { adapter: a } = adapter();
    for (const action of ["supply", "borrow", "repay", "withdraw"]) {
      const q = await a.quote({ network: "mainnet", action, assetIn: "USDC", amountIn: "5000000" });
      expect(q).toMatchObject({ venue: "sodax", action, amountOut: "5000000", priceImpactBps: 0, route: ["USDC"] });
    }
  });

  it("never submits without LIVE_TX=1, then delegates to the gateway", async () => {
    const dry = adapter();
    const req: BuildTxRequest = { network: "mainnet", action: "swap", account: ACCOUNT };
    await expect(dry.adapter.intent!.submit(req)).rejects.toBeInstanceOf(LiveTxDisabledError);
    expect(dry.gateway.submitted).toHaveLength(0);
    const live = adapter({ live: true });
    await expect(live.adapter.intent!.submit(req)).resolves.toEqual({ intentId: "0xintent" });
    expect(live.gateway.submitted).toHaveLength(1);
  });

  it("honours params.idempotencyKey: a retried submit returns the first intent and sends nothing new", async () => {
    const live = adapter({ live: true });
    const req: BuildTxRequest = { network: "mainnet", action: "swap", account: ACCOUNT, params: { idempotencyKey: "0xtake:step1" } };
    const first = await live.adapter.intent!.submit(req);
    const again = await live.adapter.intent!.submit(req);
    expect(again).toEqual(first);
    expect(live.gateway.submitted).toHaveLength(1);
    await live.adapter.intent!.submit({ ...req, params: { idempotencyKey: "0xtake:step2" } });
    expect(live.gateway.submitted).toHaveLength(2);
  });

  it("the default gateway has no wallet: even LIVE_TX=1 cannot submit", async () => {
    const env = parseEnv({ LIVE_TX: "1" });
    const gateway = createSdkSodaxGateway(env, { sdk: { swaps: { getQuote: vi.fn(), getStatus: vi.fn() } } });
    await expect(gateway.submit({ network: "mainnet", action: "swap", account: ACCOUNT })).rejects.toMatchObject({ code: "no_wallet" });
  });

  it("buildTx is only available when the gateway can produce an unsigned transaction", async () => {
    const { adapter: a } = adapter();
    await expect(a.buildTx({ network: "mainnet", action: "swap", account: ACCOUNT })).rejects.toMatchObject({ code: "async_intent_only" });
    const raw = { target: USDC_ADDR, calldata: "0x1234", value: "0" };
    const { adapter: b } = adapter({ gateway: fakeGateway({ buildRawTx: async () => raw }) });
    await expect(b.buildTx({ network: "mainnet", action: "swap", account: ACCOUNT })).resolves.toEqual(raw);
  });

  it("exit routes: swap legs unwind to USDC, money-market legs withdraw", async () => {
    const { adapter: a } = adapter();
    expect(await a.exitRoute({ asset: "TSLA", action: "swap", venue: "sodax" }, "mainnet")).toMatchObject({ venue: "sodax", assets: ["TSLA", "USDC"] });
    expect(await a.exitRoute({ asset: "USDC", action: "supply", venue: "sodax" }, "mainnet")).toMatchObject({ assets: ["USDC"] });
    const r = await a.exitRoute({ asset: "USDC", action: "swap", venue: "sodax" }, "mainnet");
    expect(r.assets).toEqual(["USDC"]);
    expect(r.adapter).toBeUndefined();
  });

  it("status delegates to the gateway; solver codes map to intent states", async () => {
    const { adapter: a } = adapter({ gateway: fakeGateway({ status: async () => ({ state: "settled", txHashes: ["0xfill"] }) }) });
    await expect(a.intent!.status("0xintent")).resolves.toMatchObject({ state: "settled" });
    expect(mapSolverStatus(3, "0xfill")).toEqual({ state: "settled", txHashes: ["0xfill"] });
    expect(mapSolverStatus(4).state).toBe("failed");
    expect(mapSolverStatus(1).state).toBe("pending");
    expect(mapSolverStatus(2).state).toBe("pending");
    expect(mapSolverStatus(-1).state).toBe("pending");
  });

  it("the SDK gateway turns SDK results into quotes and statuses", async () => {
    const env = parseEnv({});
    const getQuote = vi.fn().mockResolvedValueOnce({ ok: true, value: { quoted_amount: "42" } }).mockResolvedValueOnce({ ok: false, error: { code: -4, message: "no path" } });
    const getStatus = vi.fn().mockResolvedValueOnce({ ok: true, value: { status: 3, fill_tx_hash: "0xabc" } }).mockResolvedValueOnce({ ok: false, error: new Error("down") });
    const gw = createSdkSodaxGateway(env, { sdk: { swaps: { getQuote, getStatus } } });
    await expect(gw.getSwapQuote({ srcChain: "hedera", dstChain: "hedera", srcToken: "a", dstToken: "b", amount: 7n })).resolves.toBe(42n);
    expect(getQuote).toHaveBeenCalledWith({ token_src: "a", token_src_blockchain_id: "hedera", token_dst: "b", token_dst_blockchain_id: "hedera", amount: 7n, quote_type: "exact_input" });
    await expect(gw.getSwapQuote({ srcChain: "hedera", dstChain: "hedera", srcToken: "a", dstToken: "b", amount: 7n })).rejects.toMatchObject({ code: "quote_failed" });
    await expect(gw.status("0x1")).resolves.toEqual({ state: "settled", txHashes: ["0xabc"] });
    await expect(gw.status("0x2")).resolves.toMatchObject({ state: "pending" });
  });

  it("helpers: rescale and AssetId-safe remote labels", () => {
    expect(rescale(1_000_000n, 6, 8)).toBe(100_000_000n);
    expect(rescale(100_000_999n, 8, 6)).toBe(1_000_009n);
    expect(rescale(5n, 6, 6)).toBe(5n);
    expect(remoteLabel("USDC", "0xa86a.avax")).toBe("USDC.0xa86a.avax");
    expect(remoteLabel("A:B", "x".repeat(60)).length).toBe(32);
  });
});
