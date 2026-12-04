// Fakes for executor tests (and tools tests): mirror, sender, venue adapter, clock, take rows. Not imported by production code.
import { encodeFunctionData } from "viem";
import { parseEnv } from "../config/env.js";
import type { Db } from "../db/client.js";
import { KNOWN_ABI } from "../policy/abis.js";
import { FIXTURE_ROUTER, fixtureCatalog, tokenAddress } from "../policy/fixtures.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import type { MirrorClient, ContractCallRequest, ContractCallResult } from "../lib/mirror.js";
import { hederaIdToEvmAddress } from "../lib/rpc.js";
import type { Clock, IntentStatus, VenueAdapter } from "../shared/ports.js";
import type { BuildTxRequest, Network, PlanStep, Quote, QuoteRequest, TxRequest, VenueId } from "../shared/schemas.js";
import type { SendResult, TxSender, NativeAction } from "./types.js";

export const OPERATOR_ID = "0.0.1001";
export const OPERATOR_ADDRESS = hederaIdToEvmAddress(OPERATOR_ID);
export const TAKE_ID = `0x${"ab".repeat(32)}`;
export const catalog = fixtureCatalog("testnet");

export const envFor = (live: boolean, network: Network = "testnet") =>
  parseEnv({
    NETWORK: network,
    LIVE_TX: live ? "1" : "0",
    HEDERA_TESTNET_OPERATOR_ID: OPERATOR_ID,
    HEDERA_TESTNET_OPERATOR_KEY: "11".repeat(32),
    HEDERA_MAINNET_OPERATOR_ID: OPERATOR_ID,
    HEDERA_MAINNET_OPERATOR_KEY: "11".repeat(32),
  });

export const mockHcs = createMockHcsPublisher;

/** Clock whose sleep advances time instantly. */
export function fastClock(start = 1_800_000_000_000): Clock & { t: number; sleeps: number[] } {
  const c = {
    t: start,
    sleeps: [] as number[],
    now: () => c.t,
    async sleep(ms: number) {
      c.sleeps.push(ms);
      c.t += ms;
    },
  };
  return c;
}

export async function insertTake(db: Db, takeId = TAKE_ID, status = "armed"): Promise<void> {
  await db.query("INSERT INTO users (id) VALUES ('tester') ON CONFLICT DO NOTHING");
  await db.query("INSERT INTO takes (id, user_id, text, status, network, amount_usd) VALUES ($1, 'tester', 'test take', $2, 'testnet', 100)", [takeId, status]);
}

export interface FakeMirror extends MirrorClient {
  calls: ContractCallRequest[];
  /** Decide each simulation; default: ok with 100000 gas. */
  simulate: (req: ContractCallRequest) => ContractCallResult | Promise<ContractCallResult>;
}

export function fakeMirror(): FakeMirror {
  const m: FakeMirror = {
    baseUrl: "http://mirror.test",
    calls: [],
    simulate: () => ({ ok: true, result: "0x186a0", gasEstimate: 100_000n }),
    async callContract(req) {
      m.calls.push(req);
      return m.simulate(req);
    },
    getAccount: () => Promise.reject(new Error("not used")),
    getTokenBalance: () => Promise.reject(new Error("not used")),
    getToken: () => Promise.reject(new Error("not used")),
    getTopic: () => Promise.reject(new Error("not used")),
    getContractLogs: () => Promise.reject(new Error("not used")),
    getTopicMessages: () => Promise.reject(new Error("not used")),
    getTransaction: () => Promise.reject(new Error("not used")),
  };
  return m;
}

export interface FakeSender extends TxSender {
  evm: { tx: TxRequest; gas: number; transactionId: string }[];
  native: { action: NativeAction; transactionId: string }[];
  batches: { actions: readonly NativeAction[]; transactionId: string }[];
  lookups: string[];
  onEvm: (tx: TxRequest, n: number) => SendResult | Promise<SendResult>;
  onLookup: (txId: string) => SendResult | undefined | Promise<SendResult | undefined>;
  /** Number of send calls of every kind. */
  sends(): number;
}

export const ok = (txId: string, changes: SendResult["balanceChanges"] = [], feeTinybar = "0"): SendResult => ({
  txId,
  success: true,
  status: "SUCCESS",
  balanceChanges: changes,
  feeTinybar,
});

export function fakeSender(options: { batch?: boolean; startSec?: number } = {}): FakeSender {
  let n = 0;
  const s: FakeSender = {
    accountId: OPERATOR_ID,
    evm: [],
    native: [],
    batches: [],
    lookups: [],
    onEvm: (_tx, i) => ok(`${OPERATOR_ID}@${(options.startSec ?? 1_800_000_000) + i}.000000001`),
    onLookup: () => undefined,
    sends: () => s.evm.length + s.native.length + s.batches.length,
    newTransactionId: () => `${OPERATOR_ID}@${(options.startSec ?? 1_800_000_000) + ++n}.000000001`,
    async sendEvm(tx, o) {
      s.evm.push({ tx, gas: o.gas, transactionId: o.transactionId });
      return s.onEvm(tx, s.evm.length);
    },
    async sendNative(action, o) {
      s.native.push({ action, transactionId: o.transactionId });
      return ok(o.transactionId);
    },
    async lookup(txId) {
      s.lookups.push(txId);
      return s.onLookup(txId);
    },
  };
  if (options.batch) {
    s.sendNativeBatch = async (actions, o) => {
      s.batches.push({ actions, transactionId: o.transactionId });
      return ok(o.transactionId);
    };
  }
  return s;
}

export interface FakeAdapter extends VenueAdapter {
  quotes: QuoteRequest[];
  built: BuildTxRequest[];
  submitted: BuildTxRequest[];
  statusCalls: number;
  /** Intent states returned by successive status() calls (the last one repeats). */
  states: IntentStatus[];
}

const tokenOf = (asset: string, network: Network): string => tokenAddress(fixtureCatalog(network), asset === "HBAR" ? "WHBAR" : asset, network);

/** EVM adapter 1:1 quotes through the SaucerSwap V1 router calldata; SODAX-style intents when `kind` is asyncIntent. */
export function fakeAdapter(id: VenueId = "saucerswap_v1", kind: "evm" | "asyncIntent" = "evm", networks: Network[] = ["testnet", "mainnet"]): FakeAdapter {
  const a: FakeAdapter = {
    id,
    networks,
    actions: ["swap", "unstake", "withdraw", "stake", "bridge", "supply", "borrow", "repay", "addLiquidity", "removeLiquidity"],
    executionKind: kind,
    quotes: [],
    built: [],
    submitted: [],
    statusCalls: 0,
    states: [{ state: "settled", txHashes: ["0xintent"] }],
    async quote(req) {
      a.quotes.push(req);
      const out = req.assetOut ?? "USDC";
      const slip = BigInt(req.slippageBps ?? 100);
      const amountOut = BigInt(req.amountIn);
      const quote: Quote = {
        venue: id,
        action: req.action,
        assetIn: req.assetIn,
        assetOut: out,
        amountIn: req.amountIn,
        amountOut: amountOut.toString(),
        minAmountOut: ((amountOut * (10_000n - slip)) / 10_000n).toString(),
        priceImpactBps: 10,
        route: [req.assetIn, out],
      };
      return quote;
    },
    async buildTx(req) {
      a.built.push(req);
      const q = req.quote;
      const assetIn = q?.assetIn ?? String(req.params?.assetIn);
      const assetOut = q?.assetOut ?? String(req.params?.assetOut);
      const amountIn = BigInt(q?.amountIn ?? String(req.params?.amountIn));
      const minOut = BigInt(q?.minAmountOut ?? "1");
      return {
        target: FIXTURE_ROUTER,
        calldata: encodeFunctionData({
          abi: KNOWN_ABI,
          functionName: "swapExactTokensForTokens",
          args: [amountIn, minOut, [tokenOf(assetIn, req.network), tokenOf(assetOut, req.network)] as `0x${string}`[], req.account as `0x${string}`, 9_999_999_999n],
        }),
        value: "0",
      };
    },
    async exitRoute() {
      return { venue: id, assets: ["SAUCE", "USDC"], maxSlippageBps: 100 };
    },
  };
  if (kind === "asyncIntent") {
    a.intent = {
      async submit(req) {
        a.submitted.push(req);
        return { intentId: `intent-${a.submitted.length}` };
      },
      async status() {
        const i = Math.min(a.statusCalls, a.states.length - 1);
        a.statusCalls += 1;
        return a.states[i]!;
      },
    };
  }
  return a;
}

let counter = 0;
/** A swap step with a stable key. `usd` feeds the policy; amounts are base units (USDC has 6 decimals). */
export function swapStep(over: Partial<PlanStep> & { id: string; assetIn?: string; assetOut?: string; amountIn?: string; usd?: number } = { id: "s1" }): PlanStep {
  const { id, assetIn = "USDC", assetOut = "SAUCE", amountIn = "10000000", usd = 10, ...rest } = over;
  counter += 1;
  return {
    id,
    kind: "evm",
    venue: "saucerswap_v1",
    action: "swap",
    params: { assetIn, assetOut, amountIn, slippageBps: 50, needsQuote: true },
    dependsOn: [],
    preconditions: [],
    compensation: { action: "unwind", description: "swap back to USDC", params: {} },
    requiresSimulation: true,
    idempotencyKey: `${TAKE_ID}:${id}`,
    usdValue: usd,
    legId: `leg-${id}`,
    ...rest,
  };
}

export const planOf = (steps: PlanStep[], notionalUsd = 100, network: Network = "testnet") => ({
  version: 1 as const,
  takeId: TAKE_ID,
  network,
  notionalUsd,
  steps,
});

/** Balance changes of the operator for a swap: pays `out` of one asset and receives `inn` of another. */
export const swapChanges = (spend: { asset: string; amount: string }, receive: { asset: string; amount: string }): SendResult["balanceChanges"] => [
  { account: OPERATOR_ID, asset: spend.asset, amount: `-${spend.amount}` },
  { account: OPERATOR_ID, asset: receive.asset, amount: receive.amount },
];

export const USDC_ID = "0.0.5449";
export const SAUCE_ID = "0.0.1183558";
