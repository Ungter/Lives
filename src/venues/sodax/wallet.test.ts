import type { EvmRawTransactionReceipt, IEvmWalletProvider } from "@sodax/sdk";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../../config/env.js";
import type { BuildTxRequest, Quote } from "../../shared/schemas.js";
import { getVenueAdapters } from "../index.js";
import { SPOKE_INTENT_PREFIX, createSdkSodaxGateway, encodeSwapIntent, type SodaxSdkLike } from "./gateway.js";
import { defaultSodaxGateway } from "./index.js";
import { WEIBAR_PER_TINYBAR, createHederaEvmWallet, type HederaEvmRpc } from "./wallet.js";

const KEY = "11".repeat(32);
const ADDRESS = privateKeyToAccount(`0x${KEY}`).address;
const OTHER = "0x00000000000000000000000000000000b0b0b0b0";
const ZERO = "0x0000000000000000000000000000000000000000";
const USDC = "0x000000000000000000000000000000000006f89a";
const SPOKE_TX = `0x${"aa".repeat(32)}` as const;
const HUB_TX = `0x${"bb".repeat(32)}` as const;

function fakeRpc(over: Partial<HederaEvmRpc> = {}) {
  const sent: Parameters<HederaEvmRpc["sendSigned"]>[0][] = [];
  const log: string[] = [];
  const rpc: HederaEvmRpc = {
    chainId: async () => 295,
    estimateGas: async () => {
      log.push("estimate");
      return 100_000n;
    },
    gasPrice: async () => 710_000_000_000n,
    nonce: async () => 7,
    sendSigned: async (tx) => {
      sent.push(tx);
      log.push("send");
      return `0x${String(sent.length).padStart(64, "0")}`;
    },
    receipt: async () => ({ status: "0x1" }) as EvmRawTransactionReceipt,
    ...over,
  };
  return { rpc, sent, log };
}

const noSleep = async () => undefined;

describe("Hedera EVM wallet for SODAX", () => {
  it("is an EVM wallet provider for the key's address; construction makes no RPC call", async () => {
    const chainId = vi.fn(async () => 295);
    const w = createHederaEvmWallet({ privateKeyHex: `0x${KEY}`, rpc: { ...fakeRpc().rpc, chainId } });
    expect(w.chainType).toBe("EVM");
    expect(await w.getWalletAddress()).toBe(ADDRESS);
    expect(w.chainId).toBe(295);
    expect(chainId).not.toHaveBeenCalled();
    expect(() => createHederaEvmWallet({ privateKeyHex: "abc" })).toThrow(/64-hex/);
  });

  it("sends a legacy transaction: value passes through in weibar, gas = estimate + 25%, relay gas price, pending nonce", async () => {
    const { rpc, sent } = fakeRpc();
    const w = createHederaEvmWallet({ privateKeyHex: KEY, rpc, sleep: noSleep });
    const value = 40n * 10n ** 8n * WEIBAR_PER_TINYBAR; // 40 HBAR, already scaled by the SDK
    const hash = await w.sendTransaction({ from: ADDRESS, to: USDC, value, data: "0x1234" }, { expectedChainId: 295 });
    expect(hash).toMatch(/^0x0+1$/);
    expect(sent).toEqual([{ to: USDC, data: "0x1234", value, gas: 125_000n, gasPrice: 710_000_000_000n, nonce: 7 }]);
  });

  it("refuses values that are not whole tinybars, other senders, other chains and an RPC on the wrong chain", async () => {
    const { rpc, sent } = fakeRpc();
    const w = createHederaEvmWallet({ privateKeyHex: KEY, rpc, sleep: noSleep });
    await expect(w.sendTransaction({ from: ADDRESS, to: USDC, value: 4_000_000_000n, data: "0x" })).rejects.toMatchObject({ code: "bad_value" });
    await expect(w.sendTransaction({ from: OTHER, to: USDC, value: 0n, data: "0x" })).rejects.toMatchObject({ code: "wrong_sender" });
    await expect(w.sendTransaction({ from: ADDRESS, to: USDC, value: 0n, data: "0x" }, { expectedChainId: 1 })).rejects.toMatchObject({ code: "wrong_chain" });
    const wrong = createHederaEvmWallet({ privateKeyHex: KEY, rpc: { ...rpc, chainId: async () => 296 }, sleep: noSleep });
    await expect(wrong.sendTransaction({ from: ADDRESS, to: USDC, value: 0n, data: "0x" })).rejects.toMatchObject({ code: "wrong_chain" });
    expect(sent).toHaveLength(0);
  });

  it("refuses a transaction whose max fee exceeds the cap", async () => {
    const { rpc, sent } = fakeRpc({ estimateGas: async () => 10_000_000n });
    const w = createHederaEvmWallet({ privateKeyHex: KEY, rpc, maxFeeTinybar: 10n ** 8n, sleep: noSleep });
    await expect(w.sendTransaction({ from: ADDRESS, to: USDC, value: 0n, data: "0x" })).rejects.toMatchObject({ code: "fee_cap" });
    expect(sent).toHaveLength(0);
  });

  it("a nonce conflict (another process used the account) waits and retries with a fresh nonce; other errors are not retried", async () => {
    let nonce = 7;
    let calls = 0;
    const sleep = vi.fn(async () => undefined);
    const { rpc } = fakeRpc({
      nonce: async () => nonce++,
      sendSigned: async (tx) => {
        calls++;
        if (calls === 1) throw new Error("nonce too low: next nonce 8, tx nonce 7");
        return `0x${tx.nonce.toString(16).padStart(64, "0")}`;
      },
    });
    const w = createHederaEvmWallet({ privateKeyHex: KEY, rpc, sleep, nonceRetryDelayMs: 12_000 });
    expect(await w.sendTransaction({ from: ADDRESS, to: USDC, value: 0n, data: "0x" })).toBe(`0x${"8".padStart(64, "0")}`);
    expect(sleep).toHaveBeenCalledWith(12_000);

    const failing = createHederaEvmWallet({ privateKeyHex: KEY, rpc: { ...rpc, sendSigned: async () => Promise.reject(new Error("CONTRACT_REVERT_EXECUTED")) }, sleep });
    sleep.mockClear();
    await expect(failing.sendTransaction({ from: ADDRESS, to: USDC, value: 0n, data: "0x" })).rejects.toThrow(/CONTRACT_REVERT/);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("never has two of its own transactions in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { rpc, log } = fakeRpc();
    let first = true;
    const w = createHederaEvmWallet({
      privateKeyHex: KEY,
      sleep: noSleep,
      rpc: {
        ...rpc,
        sendSigned: async (tx) => {
          if (first) {
            first = false;
            await gate;
          }
          return rpc.sendSigned(tx);
        },
      },
    });
    const a = w.sendTransaction({ from: ADDRESS, to: USDC, value: 0n, data: "0x01" });
    const b = w.sendTransaction({ from: ADDRESS, to: USDC, value: 0n, data: "0x02" });
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toEqual(["estimate"]);
    release();
    await Promise.all([a, b]);
    expect(log).toEqual(["estimate", "send", "estimate", "send"]);
  });

  it("waits patiently for a lagging receipt, then times out", async () => {
    let polls = 0;
    const { rpc } = fakeRpc({ receipt: async () => (++polls < 3 ? null : ({ status: "0x1", transactionHash: SPOKE_TX } as EvmRawTransactionReceipt)) });
    const w = createHederaEvmWallet({ privateKeyHex: KEY, rpc, sleep: noSleep });
    expect((await w.waitForTransactionReceipt(SPOKE_TX)).transactionHash).toBe(SPOKE_TX);
    expect(polls).toBe(3);
    const never = createHederaEvmWallet({ privateKeyHex: KEY, rpc: { ...rpc, receipt: async () => null }, sleep: noSleep, receiptTimeoutMs: 0 });
    await expect(never.waitForTransactionReceipt(SPOKE_TX)).rejects.toMatchObject({ code: "receipt_timeout" });
  });
});

// --- gateway ------------------------------------------------------------------------------------------------------------------------

function quote(srcToken: string, dstToken: string, amountIn = "4000000000"): Quote {
  return {
    venue: "sodax",
    action: "swap",
    assetIn: srcToken === ZERO ? "HBAR" : "USDC",
    assetOut: dstToken === ZERO ? "HBAR" : "USDC",
    amountIn,
    amountOut: "2000000",
    minAmountOut: "1980000",
    priceImpactBps: 0,
    route: ["HBAR", "USDC"],
    details: { srcChain: "hedera", dstChain: "hedera", srcToken, dstToken },
  };
}

function swapRequest(over: Partial<BuildTxRequest> = {}): BuildTxRequest {
  return { network: "mainnet", action: "swap", account: ADDRESS, quote: quote(ZERO, USDC), ...over };
}

function fakeWallet(receiptStatus = "0x1"): IEvmWalletProvider & { sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    sent,
    chainType: "EVM",
    getWalletAddress: async () => ADDRESS,
    sendTransaction: async (tx) => (sent.push(tx), SPOKE_TX),
    waitForTransactionReceipt: async () => ({ status: receiptStatus }) as EvmRawTransactionReceipt,
  };
}

function fakeSdk(over: Partial<SodaxSdkLike["swaps"]> = {}) {
  const swaps = {
    getQuote: vi.fn(),
    getStatus: vi.fn(async () => ({ ok: true as const, value: { status: 2 } })),
    getSwapDeadline: vi.fn(async () => ({ ok: true as const, value: 1_800_000_900n })),
    isAllowanceValid: vi.fn(async () => ({ ok: true as const, value: false })),
    approve: vi.fn(async () => ({ ok: true as const, value: `0x${"cc".repeat(32)}` })),
    swap: vi.fn(async () => ({ ok: true as const, value: { solverExecutionResponse: { intent_hash: `0x${"dd".repeat(32)}` }, intentDeliveryInfo: { srcTxHash: SPOKE_TX, dstTxHash: HUB_TX } } })),
    getDetailedStatus: vi.fn(),
    getIntent: vi.fn(async () => ({ ok: true as const, value: { intentId: 1n } })),
    cancelIntent: vi.fn(async () => ({ ok: true as const, value: { srcChainTxHash: SPOKE_TX, dstChainTxHash: HUB_TX } })),
    ...over,
  };
  return { swaps } as SodaxSdkLike & { swaps: typeof swaps };
}

describe("wallet-bound SODAX gateway", () => {
  const env = parseEnv({ LIVE_TX: "1" });

  it("native HBAR in: no approval, swap() with the quote's floor and the hub deadline; the id is the hub intent tx getStatus keys on", async () => {
    const sdk = fakeSdk();
    const wallet = fakeWallet();
    const gw = createSdkSodaxGateway(env, { sdk, walletProvider: wallet });
    expect(await gw.submit(swapRequest())).toEqual({ intentId: HUB_TX });
    expect(sdk.swaps.isAllowanceValid).not.toHaveBeenCalled();
    expect(sdk.swaps.approve).not.toHaveBeenCalled();
    expect(sdk.swaps.getSwapDeadline).toHaveBeenCalledWith(900n);
    expect(sdk.swaps.swap).toHaveBeenCalledWith({
      params: {
        inputToken: ZERO,
        outputToken: USDC,
        inputAmount: 4_000_000_000n,
        minOutputAmount: 1_980_000n,
        deadline: 1_800_000_900n,
        allowPartialFill: false,
        srcChainKey: "hedera",
        dstChainKey: "hedera",
        srcAddress: ADDRESS,
        dstAddress: ADDRESS,
        data: "0x",
      },
      walletProvider: wallet,
    });
    await gw.status(HUB_TX);
    expect(sdk.swaps.getStatus).toHaveBeenCalledWith({ intent_tx_hash: HUB_TX });
  });

  it("HTS input with a short allowance: approve, wait for the receipt, then swap; a reverted approval stops before the deposit", async () => {
    const sdk = fakeSdk();
    const req = swapRequest({ quote: quote(USDC, ZERO, "2000000") });
    await createSdkSodaxGateway(env, { sdk, walletProvider: fakeWallet() }).submit(req);
    expect(sdk.swaps.isAllowanceValid).toHaveBeenCalledTimes(1);
    expect(sdk.swaps.approve).toHaveBeenCalledWith(expect.objectContaining({ raw: false }));
    expect(sdk.swaps.swap).toHaveBeenCalledTimes(1);

    const reverted = fakeSdk();
    await expect(createSdkSodaxGateway(env, { sdk: reverted, walletProvider: fakeWallet("0x0") }).submit(req)).rejects.toMatchObject({ code: "approve_failed" });
    expect(reverted.swaps.swap).not.toHaveBeenCalled();

    const enough = fakeSdk({ isAllowanceValid: vi.fn(async () => ({ ok: true as const, value: true })) });
    await createSdkSodaxGateway(env, { sdk: enough, walletProvider: fakeWallet() }).submit(req);
    expect(enough.swaps.approve).not.toHaveBeenCalled();
  });

  it("the wallet must be the step's account; non-swap actions are refused", async () => {
    const sdk = fakeSdk();
    const gw = createSdkSodaxGateway(env, { sdk, walletProvider: fakeWallet() });
    await expect(gw.submit(swapRequest({ account: OTHER }))).rejects.toMatchObject({ code: "account_mismatch" });
    await expect(gw.submit(swapRequest({ action: "bridgeOut" }))).rejects.toMatchObject({ code: "unsupported" });
    expect(sdk.swaps.swap).not.toHaveBeenCalled();
  });

  it("params.dstAddress delivers to a third party (an EVM address on Hedera)", async () => {
    const sdk = fakeSdk();
    const gw = createSdkSodaxGateway(env, { sdk, walletProvider: fakeWallet() });
    await gw.submit(swapRequest({ params: { dstAddress: OTHER } }));
    expect(vi.mocked(sdk.swaps.swap!).mock.calls[0]?.[0]).toMatchObject({ params: { srcAddress: ADDRESS, dstAddress: OTHER } });
    expect(() => encodeSwapIntent(swapRequest({ params: { dstAddress: "0.0.1234" } }), 1n)).toThrow(/EVM address/);
  });

  it("a late relay is tracked by the spoke tx (status via getDetailedStatus); a solver refusal fails with the hashes to recover", async () => {
    const late = fakeSdk({ swap: vi.fn(async () => ({ ok: false as const, error: { code: "RELAY_TIMEOUT", message: "relay timeout", context: { srcTxHash: SPOKE_TX } } })) });
    vi.mocked(late.swaps.getDetailedStatus!)
      .mockResolvedValueOnce({ ok: true, value: { source: "backend", data: { status: "relaying" } } })
      .mockResolvedValueOnce({ ok: true, value: { source: "solver", dstTxHash: HUB_TX, data: { status: 3, fill_tx_hash: "0xfill" } } });
    const gw = createSdkSodaxGateway(env, { sdk: late, walletProvider: fakeWallet() });
    const { intentId } = await gw.submit(swapRequest());
    expect(intentId).toBe(`${SPOKE_INTENT_PREFIX}hedera:${SPOKE_TX}`);
    expect(await gw.status(intentId)).toMatchObject({ state: "pending", detail: "backend relaying" });
    expect(await gw.status(intentId)).toEqual({ state: "settled", txHashes: ["0xfill"] });
    expect(late.swaps.getDetailedStatus).toHaveBeenCalledWith({ srcChainKey: "hedera", srcTxHash: SPOKE_TX });

    const refused = fakeSdk({ swap: vi.fn(async () => ({ ok: false as const, error: { code: "EXTERNAL_API_ERROR", message: "solver refused", context: { srcTxHash: SPOKE_TX, dstTxHash: HUB_TX, solverCode: -4 } } })) });
    const err = await createSdkSodaxGateway(env, { sdk: refused, walletProvider: fakeWallet() }).submit(swapRequest()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "swap_unfilled" });
    expect(String((err as Error).message)).toContain(HUB_TX);
    expect(String((err as Error).message)).toContain("solver code -4");
  });

  it("refuses a Hedera-bound HTS output when the recipient is not associated (the delivery would run out of gas)", async () => {
    const sdk = fakeSdk();
    const isAssociated = vi.fn(async () => false as boolean | undefined);
    const gw = createSdkSodaxGateway(env, { sdk, walletProvider: fakeWallet(), isAssociated });
    await expect(gw.submit(swapRequest())).rejects.toMatchObject({ code: "not_associated" });
    expect(isAssociated).toHaveBeenCalledWith(ADDRESS, USDC);
    isAssociated.mockResolvedValueOnce(undefined);
    await expect(gw.submit(swapRequest())).rejects.toMatchObject({ code: "association_unknown" });
    expect(sdk.swaps.swap).not.toHaveBeenCalled();
    isAssociated.mockResolvedValue(true);
    await gw.submit(swapRequest());
    // native HBAR output needs no association
    isAssociated.mockClear();
    await gw.submit(swapRequest({ quote: quote(USDC, ZERO, "2000000") }));
    expect(isAssociated).not.toHaveBeenCalled();
  });

  it("SOLVED is settled only once the fill's relay packets are executed on the destination chain", async () => {
    const packets: { status: string; conn_sn: number; dst_chain_id: number; dst_tx_hash?: string }[] = [{ status: "executing", conn_sn: 1, dst_chain_id: 18501 }];
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ success: true, data: packets })));
    const sdk = fakeSdk({ getStatus: vi.fn(async () => ({ ok: true as const, value: { status: 3, fill_tx_hash: "0xfill" } })) });
    const gw = createSdkSodaxGateway(env, { sdk: { swaps: { ...sdk.swaps, relayerApiEndpoint: "https://relay.test" } }, fetchImpl });
    expect(await gw.status(HUB_TX)).toMatchObject({ state: "pending", detail: expect.stringContaining("conn_sn 1 to chain 18501 executing") });
    expect(JSON.parse(String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ action: "get_transaction_packets", params: { chain_id: "146", tx_hash: "0xfill" } });
    packets[0] = { status: "executed", conn_sn: 1, dst_chain_id: 18501, dst_tx_hash: "0xdelivered" };
    expect(await gw.status(HUB_TX)).toEqual({ state: "settled", txHashes: ["0xfill", "0xdelivered"] });
    fetchImpl.mockRejectedValueOnce(new Error("down"));
    expect(await gw.status(HUB_TX)).toMatchObject({ state: "settled", detail: expect.stringContaining("not verified") });
  });

  it("cancel reads the intent from its hub tx and cancels it from Hedera with the wallet", async () => {
    const sdk = fakeSdk();
    const wallet = fakeWallet();
    await createSdkSodaxGateway(env, { sdk, walletProvider: wallet }).cancel!(HUB_TX);
    expect(sdk.swaps.getIntent).toHaveBeenCalledWith(HUB_TX);
    expect(sdk.swaps.cancelIntent).toHaveBeenCalledWith({ params: { srcChainKey: "hedera", intent: { intentId: 1n } }, walletProvider: wallet });
    await expect(createSdkSodaxGateway(env, { sdk }).cancel!(HUB_TX)).rejects.toMatchObject({ code: "no_wallet" });
  });
});

describe("default SODAX gateway wiring", () => {
  const keyEnv = { HEDERA_MAINNET_OPERATOR_ID: "0.0.1001", HEDERA_MAINNET_OPERATOR_KEY: KEY };
  const req = (account: string): BuildTxRequest => ({ network: "mainnet", action: "swap", account: account as `0x${string}`, quote: quote(ZERO, USDC) });

  it("is wallet-bound only on mainnet with LIVE_TX=1 and a mainnet key; read-only otherwise", async () => {
    // wallet-bound: the wallet answers before anything goes out (a different account is refused by the wallet check, no network needed)
    await expect(defaultSodaxGateway(parseEnv({ ...keyEnv, LIVE_TX: "1" }), "mainnet").submit(req(OTHER))).rejects.toMatchObject({ code: "account_mismatch" });
    for (const [env, network] of [
      [parseEnv({ ...keyEnv, LIVE_TX: "0" }), "mainnet"],
      [parseEnv({ ...keyEnv, LIVE_TX: "1" }), "testnet"],
      [parseEnv({ LIVE_TX: "1" }), "mainnet"],
    ] as const) {
      await expect(defaultSodaxGateway(env, network).submit(req(ADDRESS))).rejects.toMatchObject({ code: "no_wallet" });
    }
  });

  it("the registry's SODAX adapter gets the wallet-bound gateway on mainnet + LIVE_TX=1 and still checks LIVE_TX itself", async () => {
    const live = getVenueAdapters("mainnet", { env: parseEnv({ ...keyEnv, LIVE_TX: "1" }) }).find((a) => a.id === "sodax")!;
    await expect(live.intent!.submit(req(OTHER))).rejects.toMatchObject({ code: "account_mismatch" });
    const dry = getVenueAdapters("mainnet", { env: parseEnv(keyEnv) }).find((a) => a.id === "sodax")!;
    await expect(dry.intent!.submit(req(ADDRESS))).rejects.toMatchObject({ code: "live_tx_disabled" });
  });
});
