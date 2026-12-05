import fc from "fast-check";
import { decodeFunctionData, encodeFunctionResult, getAddress, pad, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { getCatalog } from "../../catalog/index.js";
import { parseEnv } from "../../config/env.js";
import { createManualClock } from "../../lib/clock.js";
import { createMirrorClient } from "../../lib/mirror.js";
import { createPolicyEngine } from "../../policy/engine.js";
import { fakePrices, fixtureCatalog, testProfile } from "../../policy/fixtures.js";
import { hederaIdToEvmAddress } from "../../lib/rpc.js";
import { CatalogAssetSchema, type PolicyContext, type TxRequest } from "../../shared/schemas.js";
import { NoRouteError, VenueError, VenueRevertError } from "../common.js";
import type { EvmReader } from "../types.js";
import { getVenueAdapters } from "../index.js";
import { ccipRouterAbi, itsAbi, oftAbi } from "./abi.js";
import { runBridgeCli } from "./cli.js";
import { toolAvailable, toolNameForStep } from "../../router/index.js";
import { ACTION_SPECS, BridgeStatusTool, VenueActionTool, createTools, type ToolDeps } from "../../tools/index.js";
import { chainsFor, HEDERA_IDS } from "./chains.js";
import { createAxelarAdapter, createBridgeAdapters, createCcipAdapter, createLayerZeroAdapter, removeDust, weiToTinybar } from "./index.js";
import { bridgePolicyFromEnv, createBridgeDecoders, evaluateBridgeCall, type BridgePolicy } from "./policy.js";
import { mapAxelarStatus, mapCcipStatus, mapLayerZeroStatus, trackAxelar, trackCcip, trackLayerZero } from "./status.js";
import { bridgeCatalogAssets, bridgeContracts, bridgeTokens, FIXED_CONTRACTS, withBridgeAssets } from "./tokens.js";
import { BridgeSignerRequiredError, type RemoteTx } from "./types.js";

const env = parseEnv({});
const NOW = 1_800_000_000_000;
const ACCOUNT = getAddress("0x2222222222222222222222222222222222222222");
const OTHER = getAddress("0x3333333333333333333333333333333333333333");
const ALL_ABI = [...oftAbi, ...ccipRouterAbi, ...itsAbi];

// --- fakes ----------------------------------------------------------------------------------------------------------------------------

type Handler = (args: readonly unknown[]) => unknown;
function fakeRead(handlers: Record<string, Handler>, calls: string[] = []): EvmReader {
  return async (to, data) => {
    const d = decodeFunctionData({ abi: ALL_ABI, data: data as Hex });
    calls.push(`${d.functionName}@${to.toLowerCase()}`);
    const h = handlers[d.functionName];
    if (!h) throw new VenueRevertError(`no handler for ${d.functionName}`);
    return encodeFunctionResult({ abi: ALL_ABI, functionName: d.functionName, result: h(d.args ?? []) } as never) as `0x${string}`;
  };
}

const LZ_FEE = 16_537_836_520n;
const lzHandlers = (over: Record<string, Handler> = {}): Record<string, Handler> => ({
  quoteSend: () => ({ nativeFee: LZ_FEE, lzTokenFee: 0n }),
  quoteOFT: (args) => {
    const p = args[0] as { amountLD: bigint };
    return [{ minAmountLD: 0n, maxAmountLD: 10n ** 30n }, [], { amountSentLD: p.amountLD, amountReceivedLD: p.amountLD }];
  },
  peers: () => pad("0x6c96de32cea08842dcc4058c14d3aaad7fa41dee", { size: 32 }),
  ...over,
});

const json = (body: unknown, status = 200): Response => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

function lz(handlers = lzHandlers(), extra: Partial<Parameters<typeof createLayerZeroAdapter>[0]> = {}) {
  return createLayerZeroAdapter({ env, evmRead: fakeRead(handlers), clock: createManualClock(NOW), ...extra });
}

// --- registry -------------------------------------------------------------------------------------------------------------------------

describe("registry", () => {
  it("every lane's chains carry the protocol's identifier and the chain keys are unique per network", () => {
    for (const network of ["testnet", "mainnet"] as const) {
      const keys = chainsFor(network).map((c) => c.key);
      expect(new Set(keys).size).toBe(keys.length);
      for (const t of bridgeTokens(network)) {
        for (const remote of t.remotes) {
          const c = chainsFor(network).find((x) => x.key === remote);
          expect(c, `${t.symbol} -> ${remote} on ${network}`).toBeDefined();
          if (t.protocol === "layerzero") expect(c!.lzEid).toBeDefined();
          if (t.protocol === "ccip") expect(c!.ccipSelector).toBeDefined();
          if (t.protocol === "axelar") expect(c!.axelarName).toBeDefined();
        }
      }
    }
    expect(HEDERA_IDS.mainnet.lzEid).toBe(30316);
    expect(HEDERA_IDS.testnet.lzEid).toBe(40285);
  });

  it("tokens that are in the planner catalog match it (address and decimals); the others become policy-only catalog assets", () => {
    const catalog = getCatalog("mainnet");
    for (const t of bridgeTokens("mainnet")) {
      const inCatalog = catalog.assets.find((a) => a.id === t.symbol);
      if (t.bridgeOnly) {
        expect(inCatalog, `${t.symbol} must not leak into the planner catalog`).toBeUndefined();
      } else {
        expect(inCatalog, t.symbol).toBeDefined();
        expect(t.decimals).toBe(inCatalog!.decimals);
        expect(t.address.toLowerCase()).toBe(hederaIdToEvmAddress(inCatalog!.tokenIds.mainnet!).toLowerCase());
      }
    }
  });

  it("bridge-only tokens parse as catalog assets and extend (never replace) a catalog", () => {
    for (const network of ["testnet", "mainnet"] as const) {
      const extra = bridgeCatalogAssets(network);
      expect(extra.length).toBeGreaterThan(0);
      for (const a of extra) {
        expect(CatalogAssetSchema.safeParse(a).success).toBe(true);
        expect(a.minRiskDial).toBeGreaterThanOrEqual(1);
      }
      const plain = getCatalog(network);
      const wide = withBridgeAssets(plain);
      expect(wide.assets.length).toBe(plain.assets.length + extra.length);
      expect(plain.assets.some((a) => a.id === "USDT0")).toBe(false);
    }
    expect(withBridgeAssets(getCatalog("mainnet")).assets.find((a) => a.id === "USDT0")).toMatchObject({ kind: "stable", decimals: 6, tokenIds: { mainnet: "0.0.10282787" } });
  });

  it("allowlists every contract a bridge send touches", () => {
    const list = bridgeContracts("mainnet").map((a) => a.toLowerCase());
    for (const a of [FIXED_CONTRACTS.mainnet.ccipRouter, FIXED_CONTRACTS.mainnet.axelarIts, FIXED_CONTRACTS.mainnet.link, FIXED_CONTRACTS.mainnet.whbar]) expect(list).toContain(a.toLowerCase());
    expect(list).toContain("0xe3119e23fc2371d1e6b01775ba312035425a53d6"); // USDT0 OFT
  });
});

describe("unit helpers", () => {
  it("removeDust floors to the shared-decimals precision", () => {
    expect(removeDust(1_234_567_890_123_456_789n, 18, 6)).toBe(1_234_567_000_000_000_000n);
    expect(removeDust(5_000_001n, 6, 6)).toBe(5_000_001n);
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 10n ** 30n }), (x) => removeDust(x, 18, 6) <= x && removeDust(x, 18, 6) % 10n ** 12n === 0n && x - removeDust(x, 18, 6) < 10n ** 12n));
  });
  it("weiToTinybar rounds up so a fee is never short", () => {
    expect(weiToTinybar(58_413_023_513_431_520_720n)).toBe(5_841_302_352n);
    expect(weiToTinybar(10_000_000_000n)).toBe(1n);
    expect(weiToTinybar(1n)).toBe(1n);
    expect(weiToTinybar(0n)).toBe(0n);
  });
});

// --- LayerZero ------------------------------------------------------------------------------------------------------------------------

describe("LayerZero adapter", () => {
  it("quotes the OFT fee in tinybars and builds send() with an exact msg.value", async () => {
    const calls: string[] = [];
    const a = createLayerZeroAdapter({ env, evmRead: fakeRead(lzHandlers(), calls), clock: createManualClock(NOW) });
    const q = await a.quote({ network: "mainnet", action: "bridge", assetIn: "USDT0", amountIn: "5000000", params: { dstChain: "ethereum" } });
    expect(q).toMatchObject({ venue: "layerzero", assetIn: "USDT0", amountOut: "5000000", minAmountOut: "5000000", priceImpactBps: 0 });
    expect(q.details).toMatchObject({ dstChain: "ethereum", feeToken: "HBAR", feeAmount: LZ_FEE.toString(), nativeValue: LZ_FEE.toString(), dstEid: 30101, estimatedSeconds: 300 });
    expect(calls.some((c) => c.startsWith("quoteSend@0xe3119e23fc2371d1e6b01775ba312035425a53d6"))).toBe(true);
    const tx = await a.buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, quote: q });
    expect(tx.target.toLowerCase()).toBe("0xe3119e23fc2371d1e6b01775ba312035425a53d6");
    expect(tx.value).toBe(LZ_FEE.toString());
    const d = decodeFunctionData({ abi: oftAbi, data: tx.calldata as Hex });
    const [p, fee, refund] = d.args as unknown as [{ dstEid: number; to: Hex; amountLD: bigint; minAmountLD: bigint }, { nativeFee: bigint }, string];
    expect(d.functionName).toBe("send");
    expect(p).toMatchObject({ dstEid: 30101, amountLD: 5_000_000n, minAmountLD: 5_000_000n });
    expect(p.to.toLowerCase()).toBe(pad(ACCOUNT.toLowerCase() as Hex, { size: 32 }));
    expect(fee.nativeFee).toBe(LZ_FEE);
    expect(refund).toBe(ACCOUNT);
    // the approval the OFT adapter needs: token.approve(oft, amount)
    const fq = await a.quoteFee({ network: "mainnet", direction: "out", asset: "USDT0", amount: 5_000_000n, dstChain: "ethereum" });
    const approval = a.buildApproval(fq)!;
    expect(approval.target.toLowerCase()).toBe("0x00000000000000000000000000000000009ce723");
    expect(approval.value).toBe("0");
  });

  it("builds from params alone (asset, amount, dstChain) and honours a different own recipient", async () => {
    const a = lz();
    const tx = await a.buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, params: { asset: "USDT0", amount: "7000000", dstChain: "arbitrum", recipient: OTHER } });
    const [p] = decodeFunctionData({ abi: oftAbi, data: tx.calldata as Hex }).args as unknown as [{ to: Hex; dstEid: number }];
    expect(p.dstEid).toBe(30110);
    expect(p.to.toLowerCase()).toBe(pad(OTHER.toLowerCase() as Hex, { size: 32 }));
  });

  it("refuses unknown tokens, unreachable chains, lanes without a peer, zero amounts and non-EVM recipients", async () => {
    const a = lz();
    await expect(a.quote({ network: "mainnet", action: "bridge", assetIn: "USDC", amountIn: "1000000", params: { dstChain: "ethereum" } })).rejects.toBeInstanceOf(NoRouteError);
    await expect(a.quote({ network: "mainnet", action: "bridge", assetIn: "USDT0", amountIn: "1000000", params: { dstChain: "base" } })).rejects.toThrow(/no layerzero lane/);
    await expect(a.quote({ network: "mainnet", action: "bridge", assetIn: "USDT0", amountIn: "1000000", params: { dstChain: "solana" } })).rejects.toBeInstanceOf(NoRouteError);
    await expect(a.quote({ network: "mainnet", action: "bridge", assetIn: "USDT0", amountIn: "0", params: { dstChain: "ethereum" } })).rejects.toBeInstanceOf(VenueError);
    await expect(a.quote({ network: "mainnet", action: "bridge", assetIn: "USDT0", amountIn: "1000000" })).rejects.toThrow(/dstChain is required/);
    await expect(a.quote({ network: "mainnet", action: "stake", assetIn: "USDT0", amountIn: "1" })).rejects.toThrow(/cannot be quoted/);
    await expect(a.buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, params: { asset: "USDT0", amount: "1000000", dstChain: "ethereum", recipient: "bc1qxyz" } })).rejects.toThrow(/not an EVM address/);
    const reverting = lz(lzHandlers({ quoteSend: () => { throw new VenueRevertError("LZ_NoPeer"); } }));
    await expect(reverting.quote({ network: "mainnet", action: "bridge", assetIn: "USDT0", amountIn: "1000000", params: { dstChain: "ethereum" } })).rejects.toThrow(/lane not available on-chain/);
    // testnet has the endpoint but no OFT token in the registry
    await expect(a.quote({ network: "testnet", action: "bridge", assetIn: "USDT0", amountIn: "1000000", params: { dstChain: "ethereum" } })).rejects.toBeInstanceOf(NoRouteError);
  });

  it("rejects an amount over the OFT limit", async () => {
    const a = lz(lzHandlers({ quoteOFT: () => [{ minAmountLD: 0n, maxAmountLD: 1_000n }, [], { amountSentLD: 5_000_000n, amountReceivedLD: 5_000_000n }] }));
    await expect(a.quote({ network: "mainnet", action: "bridge", assetIn: "USDT0", amountIn: "5000000", params: { dstChain: "ethereum" } })).rejects.toThrow(/exceeds the OFT limit/);
  });

  it("bridge-in: finds the remote OFT through peers(), quotes on the source chain and stops at the wallet (BLOCKER) unless a signer is configured", async () => {
    const remoteCalls: string[] = [];
    const remoteRead = async (chain: { key: string }, to: string, data: Hex): Promise<Hex> => {
      const d = decodeFunctionData({ abi: oftAbi, data });
      remoteCalls.push(`${chain.key}:${d.functionName}@${to.toLowerCase()}`);
      const result =
        d.functionName === "quoteSend" ? { nativeFee: 123_456_789_000_000n, lzTokenFee: 0n } : d.functionName === "approvalRequired" ? true : d.functionName === "token" ? "0xdAC17F958D2ee523a2206206994597C13D831ec7" : undefined;
      return encodeFunctionResult({ abi: oftAbi, functionName: d.functionName, result } as never) as Hex;
    };
    const a = lz(lzHandlers(), { bridges: { remoteRead } });
    const q = await a.quote({ network: "mainnet", action: "bridgeIn", assetIn: "USDT0", amountIn: "9000000", params: { srcChain: "ethereum" } });
    expect(q.details).toMatchObject({ direction: "in", srcChain: "ethereum", dstChain: "hedera", remoteOft: getAddress("0x6c96de32cea08842dcc4058c14d3aaad7fa41dee") });
    const req = { network: "mainnet" as const, action: "bridgeIn", account: ACCOUNT, quote: q, params: { sender: OTHER } };
    const tx = await a.buildRemoteTx(req);
    expect(tx).toMatchObject({ chain: "ethereum", evmChainId: 1, to: getAddress("0x6c96de32cea08842dcc4058c14d3aaad7fa41dee"), value: "123456789000000" });
    expect(tx.approve).toMatchObject({ token: getAddress("0xdAC17F958D2ee523a2206206994597C13D831ec7"), amount: "9000000" });
    const [p] = decodeFunctionData({ abi: oftAbi, data: tx.data }).args as unknown as [{ dstEid: number; to: Hex }];
    expect(p.dstEid).toBe(30316);
    expect(p.to.toLowerCase()).toBe(pad(ACCOUNT.toLowerCase() as Hex, { size: 32 }));
    expect(remoteCalls.length).toBeGreaterThan(0);
    // no signer: the intent stops with the exact transaction to sign
    await expect(a.intent!.submit(req)).rejects.toBeInstanceOf(BridgeSignerRequiredError);
    // with a signer the intent id carries the tx hash and status() maps the scan answer
    const sent: RemoteTx[] = [];
    const hash = `0x${"ab".repeat(32)}`;
    const signed = lz(lzHandlers(), {
      bridges: {
        remoteRead,
        remoteSigner: async (t) => (sent.push(t), { txHash: hash }),
        fetchImpl: (async () => json({ data: [{ guid: "0xguid", status: { name: "DELIVERED" }, source: { tx: { txHash: hash } }, destination: { tx: { txHash: "0xdst" } } }] })) as typeof fetch,
      },
    });
    const { intentId } = await signed.intent!.submit(req);
    expect(intentId).toBe(`layerzero:${hash}`);
    expect(sent).toHaveLength(1);
    expect(await signed.intent!.status(intentId)).toEqual({ state: "settled", txHashes: ["0xdst"], detail: "DELIVERED" });
  });
});

// --- CCIP -----------------------------------------------------------------------------------------------------------------------------

describe("CCIP adapter", () => {
  const FEE = 611_365_131n;
  const handlers = { getFee: () => FEE } as Record<string, Handler>;
  const ccip = () => createCcipAdapter({ env, evmRead: fakeRead(handlers), clock: createManualClock(NOW) });

  it("quotes getFee, pays natively (msg.value = fee) and builds ccipSend with an own receiver and no payload", async () => {
    const a = ccip();
    const q = await a.quote({ network: "mainnet", action: "bridge", assetIn: "FRNT", amountIn: "5000000", params: { dstChain: "base" } });
    expect(q).toMatchObject({ venue: "ccip", amountOut: "5000000" });
    expect(q.details).toMatchObject({ feeToken: "HBAR", feeAmount: FEE.toString(), selector: "15971525489660198786", spender: FIXED_CONTRACTS.mainnet.ccipRouter });
    const tx = await a.buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, quote: q });
    expect(tx.target).toBe(FIXED_CONTRACTS.mainnet.ccipRouter);
    expect(tx.value).toBe(FEE.toString());
    const d = decodeFunctionData({ abi: ccipRouterAbi, data: tx.calldata as Hex });
    const [selector, msg] = d.args as unknown as [bigint, { receiver: Hex; data: Hex; feeToken: string; tokenAmounts: { token: string; amount: bigint }[]; extraArgs: Hex }];
    expect(d.functionName).toBe("ccipSend");
    expect(selector).toBe(15971525489660198786n);
    expect(msg.receiver.toLowerCase()).toBe(pad(ACCOUNT.toLowerCase() as Hex, { size: 32 }));
    expect(msg.data).toBe("0x");
    expect(msg.feeToken).toBe("0x0000000000000000000000000000000000000000");
    expect(msg.tokenAmounts).toEqual([{ token: getAddress("0x5E817F2AbCCB9095585D26c2a3ce234a440574Fc"), amount: 5_000_000n }]);
    expect(msg.extraArgs.startsWith("0x181dcf10")).toBe(true);
  });

  it("an ERC-20 fee token (WHBAR or LINK) attaches no native value", async () => {
    const a = ccip();
    for (const feeToken of ["WHBAR", "LINK"] as const) {
      const q = await a.quote({ network: "mainnet", action: "bridge", assetIn: "FRNT", amountIn: "5000000", params: { dstChain: "ethereum", feeToken } });
      const tx = await a.buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, quote: q });
      expect(tx.value).toBe("0");
      const msg = (decodeFunctionData({ abi: ccipRouterAbi, data: tx.calldata as Hex }).args as unknown as unknown[])[1] as { feeToken: string };
      expect(msg.feeToken).toBe(feeToken === "WHBAR" ? FIXED_CONTRACTS.mainnet.whbar : FIXED_CONTRACTS.mainnet.link);
    }
    await expect(a.quote({ network: "mainnet", action: "bridge", assetIn: "FRNT", amountIn: "5", params: { dstChain: "ethereum", feeToken: "ETH" } })).rejects.toThrow(/feeToken must be/);
  });

  it("has no bridge-in, no lane to chains outside the token's list, and the testnet token is CCIP-BnM", async () => {
    const a = ccip();
    expect(a.actions).not.toContain("bridgeIn");
    await expect(a.quote({ network: "mainnet", action: "bridgeIn", assetIn: "FRNT", amountIn: "5000000", params: { srcChain: "ethereum" } })).rejects.toThrow(/not supported/);
    await expect(a.quote({ network: "mainnet", action: "bridge", assetIn: "XGOLD", amountIn: "5000000", params: { dstChain: "base" } })).rejects.toBeInstanceOf(NoRouteError);
    await expect(a.quote({ network: "mainnet", action: "bridge", assetIn: "FRNT", amountIn: "5000000", params: { dstChain: "bsc" } })).rejects.toBeInstanceOf(NoRouteError);
    const q = await a.quote({ network: "testnet", action: "bridge", assetIn: "CCIPBNM", amountIn: "1000000000000000", params: { dstChain: "ethereum" } });
    expect(q.details).toMatchObject({ selector: "16015286601757825753", spender: FIXED_CONTRACTS.testnet.ccipRouter });
  });
});

// --- Axelar ---------------------------------------------------------------------------------------------------------------------------

describe("Axelar adapter", () => {
  const FEE_WEI = "58413023513431520720";
  const fetchImpl = (async (url: string | URL | Request) => (String(url).includes("estimateITSFee") ? json(FEE_WEI) : json({}, 404))) as typeof fetch;
  const axelar = (extra: Partial<Parameters<typeof createAxelarAdapter>[0]> = {}) => createAxelarAdapter({ env, evmRead: fakeRead({}), clock: createManualClock(NOW), bridges: { fetchImpl }, ...extra });

  it("converts the 18-dp fee estimate to tinybars (rounded up) and builds interchainTransfer with value == gasValue", async () => {
    const a = axelar();
    const q = await a.quote({ network: "mainnet", action: "bridge", assetIn: "SAUCE", amountIn: "2500000", params: { dstChain: "base" } });
    expect(q.details).toMatchObject({ feeAmount: "5841302352", feeSource: "api", destinationChain: "base", spender: "0x1126536EfBd506dfC12f6BC0568c602e6DeEF438" });
    const tx = await a.buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, quote: q });
    expect(tx.target).toBe(FIXED_CONTRACTS.mainnet.axelarIts);
    expect(tx.value).toBe("5841302352");
    const d = decodeFunctionData({ abi: itsAbi, data: tx.calldata as Hex });
    expect(d.functionName).toBe("interchainTransfer");
    expect(d.args).toEqual([
      "0x9c9da933ed10ad3944abd417f4c2ac80c6ac6676190e391ae833aa74d4703387",
      "base",
      ACCOUNT.toLowerCase(),
      2_500_000n,
      "0x",
      5_841_302_352n,
    ]);
  });

  it("uses the exact Axelar chain name (case matters) for the destination", async () => {
    const a = axelar();
    const q = await a.quote({ network: "mainnet", action: "bridge", assetIn: "AXLUSDC", amountIn: "1000000", params: { dstChain: "ethereum" } });
    const tx = await a.buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, quote: q });
    expect((decodeFunctionData({ abi: itsAbi, data: tx.calldata as Hex }).args as unknown as unknown[])[1]).toBe("Ethereum");
  });

  it("fails closed when the fee API is down (no guessed fee)", async () => {
    const a = axelar({ bridges: { fetchImpl: (async () => json("boom", 500)) as typeof fetch } });
    await expect(a.quote({ network: "mainnet", action: "bridge", assetIn: "SAUCE", amountIn: "2500000", params: { dstChain: "base" } })).rejects.toThrow(/HTTP 500/);
  });

  it("bridge-in builds the ITS call on the source chain with the remote token manager allowance", async () => {
    const remoteRead = async (_c: { key: string }, _to: string, data: Hex): Promise<Hex> => {
      const d = decodeFunctionData({ abi: itsAbi, data });
      const result = d.functionName === "registeredTokenAddress" ? "0x9999999999999999999999999999999999999999" : "0x8888888888888888888888888888888888888888";
      return encodeFunctionResult({ abi: itsAbi, functionName: d.functionName, result } as never) as Hex;
    };
    const a = axelar({ bridges: { fetchImpl, remoteRead } });
    const q = await a.quote({ network: "mainnet", action: "bridgeIn", assetIn: "SAUCE", amountIn: "1000000", params: { srcChain: "base" } });
    const tx = await a.buildRemoteTx({ network: "mainnet", action: "bridgeIn", account: ACCOUNT, quote: q, params: { sender: OTHER } });
    expect(tx).toMatchObject({ chain: "base", evmChainId: 8453, to: FIXED_CONTRACTS.mainnet.axelarIts, value: FEE_WEI });
    expect(tx.approve).toMatchObject({ token: getAddress("0x9999999999999999999999999999999999999999"), spender: getAddress("0x8888888888888888888888888888888888888888") });
    const d = decodeFunctionData({ abi: itsAbi, data: tx.data });
    expect((d.args as unknown as unknown[])[1]).toBe("hedera");
    expect((d.args as unknown as unknown[])[2]).toBe(ACCOUNT.toLowerCase());
    await expect(a.buildRemoteTx({ network: "mainnet", action: "bridgeIn", account: ACCOUNT, quote: q })).rejects.toThrow(/needs params\.sender/);
  });
});

// --- status ---------------------------------------------------------------------------------------------------------------------------

describe("status tracking", () => {
  it("maps each protocol's words to pending / delivered / failed", () => {
    expect(["DELIVERED", "INFLIGHT", "CONFIRMING", "FAILED", "BLOCKED", "PAYLOAD_STORED"].map(mapLayerZeroStatus)).toEqual(["delivered", "pending", "pending", "failed", "failed", "failed"]);
    expect(["SUCCESS", "PENDING", "FAILED"].map(mapCcipStatus)).toEqual(["delivered", "pending", "failed"]);
    expect([mapAxelarStatus("executed"), mapAxelarStatus("approved"), mapAxelarStatus("error"), mapAxelarStatus("called", "received"), mapAxelarStatus("insufficient_fee")]).toEqual(["delivered", "pending", "failed", "delivered", "pending"]);
  });

  it("LayerZero Scan: by tx hash, 404 means not indexed yet", async () => {
    const hash = `0x${"11".repeat(32)}`;
    const seen: string[] = [];
    const f = (async (url: string) => (seen.push(url), json({ data: [{ guid: "0xg", status: { name: "INFLIGHT", message: "waiting" }, source: { tx: { txHash: hash } } }] }))) as unknown as typeof fetch;
    expect(await trackLayerZero({ txHash: hash }, "mainnet", { fetchImpl: f })).toMatchObject({ protocol: "layerzero", state: "pending", stage: "INFLIGHT", messageId: "0xg", detail: "waiting" });
    expect(seen[0]).toBe(`https://scan.layerzero-api.com/v1/messages/tx/${hash}`);
    await trackLayerZero({ txHash: hash }, "testnet", { fetchImpl: f });
    expect(seen[1]).toContain("scan-testnet.layerzero-api.com");
    const missing = (async () => json({ message: "Message not found", code: 4040 }, 404)) as unknown as typeof fetch;
    expect(await trackLayerZero({ txHash: hash }, "mainnet", { fetchImpl: missing })).toMatchObject({ state: "pending", stage: "NOT_INDEXED" });
    await expect(trackLayerZero({}, "mainnet", { fetchImpl: f })).rejects.toThrow(/needs a txHash or a guid/);
  });

  it("CCIP API: message id and tx-hash lookups", async () => {
    const id = `0x${"22".repeat(32)}`;
    const urls: string[] = [];
    const f = (async (url: string) => {
      urls.push(url);
      return url.includes("/messages?") ? json({ data: [{ messageId: id, status: "SUCCESS", sendTransactionHash: "0xs", receiptTransactionHash: "0xr" }] }) : json({ messageId: id, status: "FAILED", readyForManualExecution: true });
    }) as unknown as typeof fetch;
    expect(await trackCcip({ messageId: id }, "mainnet", { fetchImpl: f })).toMatchObject({ state: "failed", detail: expect.stringContaining("manual execution"), url: `https://ccip.chain.link/msg/${id}` });
    expect(await trackCcip({ txHash: "0xs" }, "mainnet", { fetchImpl: f })).toMatchObject({ state: "delivered", srcTxHash: "0xs", dstTxHash: "0xr" });
    expect(urls[1]).toContain("sourceTransactionHash=0xs");
  });

  it("Axelarscan GMP: executed, insufficient fee, and not indexed", async () => {
    const hash = `0x${"33".repeat(32)}`;
    const body = (data: unknown[]) => (async () => json({ data })) as unknown as typeof fetch;
    expect(await trackAxelar({ txHash: hash }, "mainnet", { fetchImpl: body([{ status: "executed", call: { transactionHash: hash, id: "m1" }, executed: { transactionHash: "0xd" } }]) })).toMatchObject({ state: "delivered", dstTxHash: "0xd", messageId: "m1" });
    expect(await trackAxelar({ txHash: hash }, "mainnet", { fetchImpl: body([{ status: "approving", is_insufficient_fee: true }]) })).toMatchObject({ state: "pending", detail: expect.stringContaining("insufficient gas") });
    expect(await trackAxelar({ txHash: hash }, "testnet", { fetchImpl: body([]) })).toMatchObject({ state: "pending", stage: "NOT_INDEXED" });
  });
});

// --- policy ---------------------------------------------------------------------------------------------------------------------------

describe("bridge policy decoders and rules", () => {
  const policy: BridgePolicy = { ownAddresses: { "*": [ACCOUNT.toLowerCase()] }, maxUsdPerTx: 100 };
  const decoders = createBridgeDecoders("mainnet");
  const decode = (tx: TxRequest) => {
    for (const d of decoders) {
      const r = d(tx.target, tx.calldata as `0x${string}`);
      if (r) return r;
    }
    return undefined;
  };

  async function sends(recipient: string = ACCOUNT) {
    const out: Record<string, TxRequest> = {};
    out.layerzero = await lz().buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, params: { asset: "USDT0", amount: "5000000", dstChain: "ethereum", recipient } });
    out.ccip = await createCcipAdapter({ env, evmRead: fakeRead({ getFee: () => 1_000_000n }) }).buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, params: { asset: "FRNT", amount: "5000000", dstChain: "base", recipient } });
    out.axelar = await createAxelarAdapter({ env, bridges: { fetchImpl: (async () => json(FEE)) as unknown as typeof fetch } }).buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, params: { asset: "SAUCE", amount: "5000000", dstChain: "base", recipient } });
    return out;
  }
  const FEE = "58413023513431520720";

  it("decodes each adapter's own transaction into a DecodedBridge with the destination recipient", async () => {
    const s = await sends();
    for (const [protocol, tx] of Object.entries(s)) {
      const d = decode(tx)!;
      expect(d, protocol).toBeDefined();
      expect(d.bridge).toMatchObject({ protocol, recipient: ACCOUNT.toLowerCase(), recipientIsEvm: true, hasPayload: false, amount: 5_000_000n });
      expect(d.bridge!.token).toBeDefined();
      expect(d.usesNativeValue).toBe(true);
      expect(evaluateBridgeCall(d.bridge!, policy, { usd: 5, network: "mainnet" })).toEqual([]);
    }
    expect(decode(s.layerzero!)!.recipients).toEqual([ACCOUNT.toLowerCase()]); // refund address is checked as a Hedera-side recipient
  });

  it("denies a recipient that is not ours, whatever the protocol", async () => {
    const s = await sends(OTHER);
    for (const tx of Object.values(s)) {
      const v = evaluateBridgeCall(decode(tx)!.bridge!, policy, { usd: 5, network: "mainnet" });
      expect(v.map((x) => x.rule)).toContain("bridge_recipient_not_own");
    }
  });

  it("denies when bridging is not configured, over the cap, to an unknown chain, with a payload or for an unknown token", () => {
    const base = { protocol: "layerzero" as const, dstChain: "ethereum", dstChainRaw: "30101", recipient: ACCOUNT.toLowerCase(), recipientIsEvm: true, token: "0x00000000000000000000000000000000009ce723", amount: 5n, hasPayload: false };
    const rules = (b: Partial<typeof base>, p: BridgePolicy | null = policy, usd = 5) => evaluateBridgeCall({ ...base, ...b }, p ?? undefined, { usd, network: "mainnet" }).map((v) => v.rule);
    expect(rules({}, null)).toEqual(["bridge_unconfigured"]);
    expect(rules({})).toEqual([]);
    expect(rules({}, policy, 100.01)).toEqual(["bridge_amount_cap"]);
    expect(rules({ dstChain: undefined, dstChainRaw: "99999" })).toContain("bridge_destination_not_allowed");
    expect(rules({ dstChain: "base" })).toContain("bridge_destination_not_allowed"); // USDT0 has no LayerZero lane to Base
    expect(rules({ dstChain: "ethereum" }, { ...policy, allowedChains: ["arbitrum"] })).toContain("bridge_destination_not_allowed");
    expect(rules({ hasPayload: true })).toContain("bridge_payload_not_allowed");
    expect(rules({ token: undefined })).toContain("bridge_token_not_allowed");
    expect(rules({ token: "0x0000000000000000000000000000000000000001" })).toContain("bridge_token_not_allowed");
    expect(rules({ amount: 0n })).toContain("bridge_zero_amount");
    expect(rules({ recipientIsEvm: false, recipient: "0xabcd" })).toContain("bridge_recipient_not_own");
    expect(rules({ amount: 11n }, { ...policy, maxTokenAmount: { "0x00000000000000000000000000000000009ce723": 10n } })).toEqual(["bridge_amount_cap"]);
    // per-chain own addresses apply only to that chain
    expect(rules({}, { ownAddresses: { arbitrum: [ACCOUNT.toLowerCase()] }, maxUsdPerTx: 100 })).toContain("bridge_recipient_not_own");
    expect(rules({ dstChain: "arbitrum", dstChainRaw: "30110" }, { ownAddresses: { arbitrum: [ACCOUNT.toLowerCase()] }, maxUsdPerTx: 100 })).toEqual([]);
  });

  it("property: no recipient outside the own list is ever allowed", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 15 }), { minLength: 40, maxLength: 40 }), (digits) => {
        const hex = digits.map((n) => n.toString(16)).join("");
        const recipient = `0x${hex}`.toLowerCase();
        const v = evaluateBridgeCall(
          { protocol: "ccip", dstChain: "ethereum", dstChainRaw: "5009297550715157269", recipient, recipientIsEvm: true, token: "0x5e817f2abccb9095585d26c2a3ce234a440574fc", amount: 1n, hasPayload: false },
          policy,
          { usd: 1, network: "mainnet" },
        );
        const ok = v.length === 0;
        return ok === (recipient === ACCOUNT.toLowerCase());
      }),
    );
  });

  it("decodes only its own contracts and ignores other calldata", async () => {
    const s = await sends();
    expect(decoders.map((d) => d(OTHER, s.layerzero!.calldata as `0x${string}`))).toEqual([undefined, undefined, undefined]);
    expect(decoders.map((d) => d(s.layerzero!.target, "0xdeadbeef"))).toEqual([undefined, undefined, undefined]);
  });

  it("policyFromEnv: operator address by default, explicit JSON overrides, bad JSON fails loudly", () => {
    expect(bridgePolicyFromEnv(parseEnv({}), ACCOUNT)).toEqual({ ownAddresses: { "*": [ACCOUNT.toLowerCase()] }, maxUsdPerTx: 100 });
    expect(bridgePolicyFromEnv(parseEnv({}), undefined).ownAddresses).toEqual({});
    const explicit = bridgePolicyFromEnv(parseEnv({ BRIDGE_DEST_ADDRESSES: JSON.stringify({ Ethereum: [OTHER] }), BRIDGE_MAX_PER_TX_USD: "25" }), ACCOUNT);
    expect(explicit).toEqual({ ownAddresses: { ethereum: [OTHER.toLowerCase()] }, maxUsdPerTx: 25 });
    expect(() => bridgePolicyFromEnv(parseEnv({ BRIDGE_DEST_ADDRESSES: "{nope" }), ACCOUNT)).toThrow(/must be JSON/);
    expect(() => bridgePolicyFromEnv(parseEnv({ BRIDGE_DEST_ADDRESSES: "[]" }), ACCOUNT)).toThrow(/JSON object/);
  });
});

// --- policy engine, end to end --------------------------------------------------------------------------------------------------------

describe("policy engine postCore on bridge sends", () => {
  const clock = createManualClock(NOW);
  const catalog = withBridgeAssets(fixtureCatalog("mainnet"));
  const engine = (over: Partial<Parameters<typeof createPolicyEngine>[0]> = {}) =>
    createPolicyEngine({
      network: "mainnet",
      profile: testProfile({ riskDial: 1 }),
      prices: fakePrices(clock, { "USDT0/USD": 1, "HBAR/USD": 0.1 }),
      catalog,
      clock,
      allowedContracts: bridgeContracts("mainnet"),
      allowedRecipients: [ACCOUNT],
      decoders: createBridgeDecoders("mainnet"),
      bridges: { ownAddresses: { "*": [ACCOUNT.toLowerCase()] }, maxUsdPerTx: 100 },
      ...over,
    });

  async function ctx(recipient: string = ACCOUNT, amount = "50000000"): Promise<PolicyContext> {
    const tx = await lz().buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, params: { asset: "USDT0", amount, dstChain: "ethereum", recipient } });
    return { network: "mainnet", phase: "execute", toolName: "layerzero_bridge_tool", venue: "layerzero", action: "bridge", tx, params: { assetIn: "USDT0", amountIn: amount }, assets: ["USDT0"], slippageBps: 0, actor: "owner" };
  }

  it("allows a bridge of $50 USDT0 to our own address", async () => {
    const d = await engine().evaluate("postCore", await ctx());
    expect(d.outcome, JSON.stringify(d.reasons)).toBe("allow");
  });

  it("denies a foreign recipient, an over-cap amount and a missing bridge policy", async () => {
    expect((await engine().evaluate("postCore", await ctx(OTHER))).reasons.map((r) => r.rule)).toContain("bridge_recipient_not_own");
    expect((await engine().evaluate("postCore", await ctx(ACCOUNT, "150000000"))).reasons.map((r) => r.rule)).toContain("bridge_amount_cap");
    const noPolicy = await engine({ bridges: undefined }).evaluate("postCore", await ctx());
    expect(noPolicy.outcome).toBe("deny");
    expect(noPolicy.reasons.map((r) => r.rule)).toContain("bridge_unconfigured");
  });

  it("a dial-0 profile cannot use the bridge venues, and the catalog check still guards unknown tokens", async () => {
    const dial0 = await engine({ profile: testProfile({ riskDial: 0 }) }).evaluate("postCore", await ctx());
    expect(dial0.reasons.map((r) => r.rule)).toEqual(expect.arrayContaining(["venue_not_allowed"]));
    const plain = await engine({ catalog: fixtureCatalog("mainnet") }).evaluate("postCore", await ctx());
    expect(plain.reasons.map((r) => r.rule)).toContain("asset_not_allowed");
  });
});

// --- registry wiring ------------------------------------------------------------------------------------------------------------------

describe("venue registry", () => {
  it("lists the bridges after SODAX on both networks, each with its own actions", () => {
    for (const network of ["testnet", "mainnet"] as const) {
      const ids = getVenueAdapters(network, { env }).map((a) => a.id);
      for (const id of ["layerzero", "ccip", "axelar"]) expect(ids).toContain(id);
    }
    const adapters = createBridgeAdapters({ env });
    expect(adapters.map((a) => a.protocol)).toEqual(["layerzero", "ccip", "axelar"]);
    for (const a of adapters) {
      expect(a.executionKind).toBe("evm");
      expect(a.actions).toContain("bridge");
      expect(a.tokens("mainnet").length).toBeGreaterThan(0);
    }
  });

  it("exit routes keep the asset in place (a bridge is not an unwind)", async () => {
    const r = await lz().exitRoute({ asset: "USDT0", action: "bridge", venue: "layerzero" }, "mainnet");
    expect(r).toMatchObject({ venue: "layerzero", assets: ["USDT0"], maxSlippageBps: 0 });
  });
});

// --- tools -----------------------------------------------------------------------------------------------------------------------------

describe("bridge tools", () => {
  const clock = createManualClock(NOW);
  const adapters = [lz(), createCcipAdapter({ env, evmRead: fakeRead({ getFee: () => 1_000_000n }) })];
  const deps: ToolDeps = {
    network: "mainnet",
    venues: adapters,
    account: ACCOUNT,
    catalog: withBridgeAssets(getCatalog("mainnet")),
    prices: fakePrices(clock, { "USDT0/USD": 1 }),
    clock,
    executor: { executePlan: async () => Promise.reject(new Error("never sent")), exitTake: async () => Promise.reject(new Error("x")), status: async () => Promise.reject(new Error("x")) },
  };

  it("router and plugin agree: the bridge tools exist on both networks next to the status tool", () => {
    const names = createTools(deps).map((t) => t.method);
    expect(names).toEqual(expect.arrayContaining(["layerzero_bridge_tool", "ccip_bridge_tool", "bridge_status_tool"]));
    expect(names).not.toContain("axelar_bridge_tool"); // no axelar adapter in these deps
    for (const spec of ACTION_SPECS.filter((s) => s.method.endsWith("_bridge_tool") && s.venues.some((v) => v !== "sodax"))) expect(toolAvailable(spec.method, "testnet") && toolAvailable(spec.method, "mainnet")).toBe(true);
    expect(toolNameForStep("layerzero", "bridge")).toBe("layerzero_bridge_tool");
    expect(toolNameForStep("axelar", "bridgeIn")).toBe("axelar_bridge_tool");
  });

  it("the bridge tool prepares the exact transaction the policy inspects, values it in USD and never calls the executor itself", async () => {
    const tool = new VenueActionTool(ACTION_SPECS.find((s) => s.method === "layerzero_bridge_tool")!, deps);
    const n = await tool.normalizeParams({ takeId: `0x${"ab".repeat(32)}`, assetIn: "USDT0", amountIn: "5000000", dstChain: "ethereum" });
    expect(n).toMatchObject({ venue: "layerzero", action: "bridge", dstChain: "ethereum", usdValue: 5 });
    const core = await tool.coreAction(n);
    expect(core.tx!.value).toBe(LZ_FEE.toString());
    const [p] = decodeFunctionData({ abi: oftAbi, data: core.tx!.calldata as Hex }).args as unknown as [{ dstEid: number; to: Hex }];
    expect(p.dstEid).toBe(30101);
    expect(p.to.toLowerCase()).toBe(pad(ACCOUNT.toLowerCase() as Hex, { size: 32 }));
    expect(core.step).toMatchObject({ kind: "evm", venue: "layerzero", action: "bridge" });
    await expect(tool.normalizeParams({ takeId: `0x${"ab".repeat(32)}`, assetIn: "USDT0", amountIn: "5000000", venue: "ccip" })).rejects.toThrow(/not valid for this tool/);
  });

  it("bridge_status_tool reports the delivery state through the adapter's tracker", async () => {
    const fetchImpl = (async () => json({ data: [{ guid: "0xg", status: { name: "DELIVERED" }, destination: { tx: { txHash: "0xdst" } } }] })) as unknown as typeof fetch;
    const tool = new BridgeStatusTool({ ...deps, venues: [createLayerZeroAdapter({ env, evmRead: fakeRead({}), bridges: { fetchImpl } })] });
    const n = await tool.normalizeParams({ protocol: "layerzero", txHash: `0x${"11".repeat(32)}` });
    const out = await tool.coreAction(n);
    expect(out.raw).toMatchObject({ protocol: "layerzero", state: "delivered", dstTxHash: "0xdst" });
    await expect(tool.normalizeParams({ protocol: "ccip" })).rejects.toThrow(/txHash or messageId/);
    await expect(new BridgeStatusTool({ ...deps, venues: [] }).coreAction({ protocol: "axelar", txHash: `0x${"11".repeat(32)}` })).rejects.toThrow(/not available/);
  });
});

// --- CLI -------------------------------------------------------------------------------------------------------------------------------

describe("bridges CLI (dry run only)", () => {
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runBridgeCli(argv, { out: (t) => void out.push(t), err: (t) => void err.push(t) }, { env, adapters: [lz(), createCcipAdapter({ env, evmRead: fakeRead({ getFee: () => 1_000_000n }) }), createAxelarAdapter({ env, bridges: { fetchImpl: (async () => json("58413023513431520720")) as unknown as typeof fetch } })] });
    return { code, out: out.join(""), err: err.join("") };
  };

  it("lists the registry, quotes in token units and builds a dry-run transaction with the policy verdict", async () => {
    const list = await run(["list", "--network=mainnet"]);
    expect(list.code).toBe(0);
    expect(JSON.parse(list.out).tokens.map((t: { token: string }) => t.token)).toEqual(expect.arrayContaining(["USDT0", "FRNT", "SAUCE"]));
    const quote = await run(["quote", "layerzero", "USDT0", "5.5", "--to=ethereum", "--network=mainnet"]);
    expect(quote.code).toBe(0);
    expect(JSON.parse(quote.out).quote).toMatchObject({ amountIn: "5500000", venue: "layerzero" });
    const build = await run(["build", "layerzero", "USDT0", "5", "--to=ethereum", "--network=mainnet", `--account=${ACCOUNT}`]);
    const built = JSON.parse(build.out);
    expect(build.code).toBe(0);
    expect(built).toMatchObject({ dryRun: true, policy: { ok: true, violations: [] } });
    expect(built.tx.value).toBe(LZ_FEE.toString());
    expect(built.approval.target.toLowerCase()).toBe("0x00000000000000000000000000000000009ce723");
  });

  it("flags a foreign recipient (exit code 3) and rejects bad input", async () => {
    const foreign = await run(["build", "ccip", "FRNT", "5", "--to=base", "--network=mainnet", `--account=${ACCOUNT}`, `--recipient=${OTHER}`]);
    expect(foreign.code).toBe(3);
    expect(JSON.parse(foreign.out).policy.violations[0].rule).toBe("bridge_recipient_not_own");
    expect((await run(["quote", "wormhole", "USDT0", "5", "--to=ethereum"])).code).toBe(1);
    expect((await run(["quote", "layerzero", "USDT0", "5"])).err).toMatch(/--to=/);
    expect((await run([])).code).toBe(2);
  });
});

// --- live, read-only (LIVE_READ=1) ----------------------------------------------------------------------------------------------------

describe.skipIf(process.env.LIVE_READ !== "1")("live: bridge contracts, tokens and fee quotes (read-only)", () => {
  const live = parseEnv({});

  it("every protocol contract and token manager is deployed on the mirror node", async () => {
    for (const network of ["mainnet", "testnet"] as const) {
      const mirrorUrl = network === "mainnet" ? "https://mainnet-public.mirrornode.hedera.com" : "https://testnet.mirrornode.hedera.com";
      for (const address of bridgeContracts(network)) {
        const res = await fetch(`${mirrorUrl}/api/v1/contracts/${address}`);
        // HTS token facades and plain ERC-20 contracts both resolve as contracts or tokens; LINK/WHBAR on testnet may be tokens
        if (res.status === 404) {
          const tok = await fetch(`${mirrorUrl}/api/v1/tokens/${address}`);
          expect(tok.status, `${network} ${address}`).toBe(200);
        } else {
          expect(res.status, `${network} ${address}`).toBe(200);
          expect(((await res.json()) as { deleted: boolean }).deleted).toBe(false);
        }
      }
      expect((await fetch(`${mirrorUrl}/api/v1/contracts/${FIXED_CONTRACTS[network].layerzeroEndpoint}`)).status).toBe(200);
      expect((await fetch(`${mirrorUrl}/api/v1/contracts/${FIXED_CONTRACTS[network].axelarGateway}`)).status).toBe(200);
    }
  }, 120_000);

  it("HTS bridge tokens match the mirror node's symbol and decimals", async () => {
    const mirror = createMirrorClient("https://mainnet-public.mirrornode.hedera.com");
    for (const t of bridgeTokens("mainnet").filter((x) => x.hederaTokenId)) {
      const info = await mirror.getToken(t.hederaTokenId!);
      expect(info.decimals, t.symbol).toBe(t.decimals);
      expect(info.deleted).not.toBe(true);
    }
  }, 120_000);

  it("LayerZero quoteSend, CCIP getFee and the Axelar fee API answer for the registry lanes", async () => {
    const [layerzero, ccip, axelar] = createBridgeAdapters({ env: live });
    const lzQuote = await layerzero!.quote({ network: "mainnet", action: "bridge", assetIn: "USDT0", amountIn: "5000000", params: { dstChain: "ethereum" } });
    expect(BigInt(String(lzQuote.details!.feeAmount))).toBeGreaterThan(0n);
    for (const chain of ["ethereum", "arbitrum", "optimism", "polygon"]) {
      expect(BigInt(String((await layerzero!.quote({ network: "mainnet", action: "bridge", assetIn: "USDT0", amountIn: "5000000", params: { dstChain: chain } })).details!.feeAmount))).toBeGreaterThan(0n);
    }
    for (const chain of ["ethereum", "arbitrum", "base", "optimism", "polygon", "avalanche"]) {
      const q = await ccip!.quote({ network: "mainnet", action: "bridge", assetIn: "FRNT", amountIn: "5000000", params: { dstChain: chain } });
      expect(BigInt(String(q.details!.feeAmount)), chain).toBeGreaterThan(0n);
    }
    const ax = await axelar!.quote({ network: "mainnet", action: "bridge", assetIn: "SAUCE", amountIn: "1000000", params: { dstChain: "base" } });
    expect(BigInt(String(ax.details!.feeAmount))).toBeGreaterThan(0n);
    const tx = await axelar!.buildTx({ network: "mainnet", action: "bridge", account: ACCOUNT, quote: ax });
    expect(BigInt(tx.value)).toBeGreaterThan(0n);
  }, 180_000);

  it("the CCIP testnet lane to Sepolia quotes", async () => {
    const ccip = createCcipAdapter({ env: live });
    const q = await ccip.quote({ network: "testnet", action: "bridge", assetIn: "CCIPBNM", amountIn: "1000000000000000", params: { dstChain: "ethereum" } });
    expect(BigInt(String(q.details!.feeAmount))).toBeGreaterThan(0n);
  }, 60_000);

  it("the public status APIs answer for an unknown message", async () => {
    const unknown = `0x${"00".repeat(31)}01`;
    expect((await trackLayerZero({ txHash: unknown }, "mainnet")).state).toBe("pending");
    expect((await trackCcip({ messageId: unknown }, "mainnet")).state).toBe("pending");
    expect((await trackAxelar({ txHash: unknown }, "mainnet")).state).toBe("pending");
  }, 60_000);
});
