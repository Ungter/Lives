// Chainlink AggregatorV3 PriceSource on Hedera, read through the JSON-RPC relay (Hashio by default). Polling only: there is no push channel.
//
// Feed proxies come from Chainlink's reference data directory (reference-data-directory.vercel.app/feeds-hedera-{testnet,mainnet}.json),
// read 2026-12-04; `description()` per proxy is checked by chainlink.test.ts (LIVE_READ=1).
//
// These feeds update on deviation (0.1–0.5%) or a 24 h heartbeat, so `updatedAt` says nothing about freshness on its own: within the
// heartbeat the answer is within the deviation band of the market. Ticks therefore carry the observation time as publishTime and the
// deviation band as confidence; a round older than heartbeat + grace is stale and is reported instead of emitted.
import { formatUnits, parseAbi, type PublicClient } from "viem";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, PriceSource, Unsubscribe } from "../shared/ports.js";
import { PriceTickSchema, type Network, type PricePair, type PriceTick } from "../shared/schemas.js";
import { PAIR_ALIASES } from "./feeds.js";
import { PairUnavailableError } from "./sources.js";

export interface ChainlinkFeed {
  address: `0x${string}`;
  /** Deviation threshold in percent (the confidence band of an in-heartbeat answer). */
  deviationPct: number;
}

const feed = (address: `0x${string}`, deviationPct = 0.5): ChainlinkFeed => ({ address, deviationPct });

export const CHAINLINK_FEEDS: Readonly<Record<Network, Readonly<Record<string, ChainlinkFeed>>>> = {
  testnet: {
    "HBAR/USD": feed("0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a"),
    "BTC/USD": feed("0x058fE79CB5775d4b167920Ca6036B824805A9ABd"),
    "ETH/USD": feed("0xb9d461e0b962aF219866aDfA7DD19C52bB9871b9"),
    "LINK/USD": feed("0xF111b70231E89D69eBC9f6C9208e9890383Ef432"),
    "USDC/USD": feed("0xb632a7e7e02d76c0Ce99d9C62c7a2d1B5F92B6B5"),
    "USDT/USD": feed("0x06823de8E77d708C4cB72Cbf04495D67afF4Bd37"),
    "DAI/USD": feed("0xdA2aBF7C90aDC73CDF5cA8d720B87bD5F5863389"),
  },
  mainnet: {
    "HBAR/USD": feed("0xAF685FB45C12b92b5054ccb9313e135525F9b5d5"),
    "HBARX/HBAR": feed("0xA40687d48DdE2Be4B7c06FF2564E85D06de343b8", 0.0000001),
    "BTC/USD": feed("0xaD01E27668658Cc8c1Ce6Ed31503D75F31eEf480"),
    "WBTC/USD": feed("0x99Ce0189331e81a2e255eF4DD35D393e16CE46d7", 0.1),
    "ETH/USD": feed("0xd2D2CB0AEb29472C3008E291355757AD6225019e"),
    "STETH/USD": feed("0xbD54606c55109c94046516d34b3A7FFb2369448D"),
    "SOL/USD": feed("0x57122b667F8DeE27DD008a9c771C466bE617bE3D"),
    "LINK/USD": feed("0xB006e5ED0B9CfF64BAD53b47582FcE3c885EA4b2"),
    "AVAX/USD": feed("0x5bB7AE4F624E68d5723558AA6671104d40C58954"),
    "BNB/USD": feed("0x4663a11fF058dFB0A58510A6D7941946711148Fa"),
    "XRP/USD": feed("0x4691839F3B1625eb15700B9B35ca83Dc72BbD79F"),
    "DOGE/USD": feed("0x6c027c13B9ea298C6706c13376f94CbBD77aa555"),
    "ADA/USD": feed("0x4809beEE1d503809EDa3c3aFDC39A7392af2C36A"),
    "DOT/USD": feed("0x869a8D083cD9cA6ED8689B3b997b2E439E2F72E1"),
    "UNI/USD": feed("0xf529666666dfD18738EE20d0F456bb5c859CB165"),
    "POL/USD": feed("0x949F2E172E868249614B6F3165F2B430B3fb49c7"),
    "SHIB/USD": feed("0x689dA15a5Eb9c3e8341301C997aE2A5b02bc0153"),
    "USDC/USD": feed("0x2b358642c7C37b6e400911e4FE41770424a7349F", 0.3),
    "USDT/USD": feed("0x8F4978D9e5eA44bF915611b73f45003c61f1BC79", 0.3),
    "DAI/USD": feed("0x64d5B38ae9f06b77F9A49Dd4d0a7f8dbd6d52e05", 0.3),
    "USD1/USD": feed("0xB11291eFeAfaA945B2809Dd3745f721C5f3c1F57", 0.3),
    "EUR/USD": feed("0x359B2E4EaFcd6FdDe10c56E32Bca332F750fCDb6", 0.3),
    "GBP/USD": feed("0xb6ef6705aEcCC31a8297A83f448e8D20d84ad9C2", 0.3),
    "JPY/USD": feed("0x6c9CEe4c84599E7B27fd27b2097cf6677076Ef58", 0.3),
    "CNY/USD": feed("0x8578E35d8376d381e0c7F73c49680c4489F1fFfb", 0.3),
    "KRW/USD": feed("0x357361f197d44133EF66DBA512e345b44312de07", 0.3),
  },
};

/** Pairs priced as the product of two feeds (HBARX has no USD feed, but Stader's exchange rate times HBAR/USD is one). */
export const CHAINLINK_DERIVED: Readonly<Record<string, readonly [string, string]>> = {
  "HBARX/USD": ["HBARX/HBAR", "HBAR/USD"],
};

const AGGREGATOR_ABI = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

/** The two AggregatorV3 reads the source needs; `viemAggregatorReader` adapts a viem client, tests pass a fake. */
export interface AggregatorReader {
  decimals(address: `0x${string}`): Promise<number>;
  latestRound(address: `0x${string}`): Promise<{ answer: bigint; updatedAt: bigint }>;
}

export function viemAggregatorReader(rpc: Pick<PublicClient, "readContract">): AggregatorReader {
  return {
    async decimals(address) {
      return Number(await rpc.readContract({ address, abi: AGGREGATOR_ABI, functionName: "decimals" }));
    },
    async latestRound(address) {
      const [, answer, , updatedAt] = await rpc.readContract({ address, abi: AGGREGATOR_ABI, functionName: "latestRoundData" });
      return { answer, updatedAt };
    },
  };
}

export class NoChainlinkFeedError extends PairUnavailableError {
  constructor(pair: string, network: Network) {
    super(pair, `no Chainlink feed on Hedera ${network} for ${pair}`);
    this.name = "NoChainlinkFeedError";
  }
}

export class StaleRoundError extends Error {
  readonly pair: string;
  constructor(pair: string, ageSec: number) {
    super(`chainlink: ${pair} round is ${ageSec}s old (past heartbeat + grace)`);
    this.name = "StaleRoundError";
    this.pair = pair;
  }
}

export interface ChainlinkPriceSourceOptions {
  network: Network;
  /** Read client (createRpcClient). Ignored when `reader` is set. */
  rpc?: Pick<PublicClient, "readContract">;
  reader?: AggregatorReader;
  /** Extra or overriding pair -> feed entries. */
  feeds?: Readonly<Record<string, ChainlinkFeed>>;
  /** Poll cadence. Default 15s. */
  pollIntervalMs?: number;
  /** Max round age: heartbeat (24 h) plus grace (30 min) by default. */
  maxRoundAgeSec?: number;
  clock?: Clock;
  logger?: Logger;
}

type Plan = readonly ChainlinkFeed[];

export function createChainlinkPriceSource(options: ChainlinkPriceSourceOptions): PriceSource {
  const { network, pollIntervalMs = 15_000, maxRoundAgeSec = 86_400 + 1_800, clock = systemClock, logger = createLogger("watcher:chainlink") } = options;
  const reader = options.reader ?? (options.rpc ? viemAggregatorReader(options.rpc) : undefined);
  if (!reader) throw new Error("createChainlinkPriceSource needs `rpc` or `reader`");
  const feeds: Readonly<Record<string, ChainlinkFeed>> = { ...CHAINLINK_FEEDS[network], ...options.feeds };
  const decimals = new Map<string, Promise<number>>();

  /** The feeds whose answers multiply to the pair's price, or undefined when the pair is not served. */
  function plan(pair: PricePair): Plan | undefined {
    const canonical = PAIR_ALIASES[pair] ?? pair;
    const direct = feeds[pair] ?? feeds[canonical];
    if (direct) return [direct];
    const legs = CHAINLINK_DERIVED[canonical]?.map((leg) => feeds[leg]);
    return legs?.every((leg) => leg !== undefined) ? (legs as ChainlinkFeed[]) : undefined;
  }

  function decimalsOf(address: `0x${string}`): Promise<number> {
    let cached = decimals.get(address);
    if (!cached) {
      cached = reader!.decimals(address);
      cached.catch(() => decimals.delete(address));
      decimals.set(address, cached);
    }
    return cached;
  }

  async function read(pair: PricePair, legs: Plan): Promise<PriceTick> {
    const nowSec = Math.floor(clock.now() / 1000);
    let price = 1;
    let band = 0;
    for (const leg of legs) {
      const [dec, round] = await Promise.all([decimalsOf(leg.address), reader!.latestRound(leg.address)]);
      if (round.answer <= 0n) throw new Error(`chainlink: non-positive answer for ${pair}`);
      const age = nowSec - Number(round.updatedAt);
      if (age > maxRoundAgeSec) throw new StaleRoundError(pair, age);
      price *= Number(formatUnits(round.answer, dec));
      band += leg.deviationPct / 100;
    }
    return PriceTickSchema.parse({ pair, price, confidence: price * band, publishTime: nowSec, source: "chainlink" });
  }

  return {
    async latest(pair) {
      const legs = plan(pair);
      if (!legs) throw new NoChainlinkFeedError(pair, network);
      return read(pair, legs);
    },

    subscribe(pairs, onTick, onError) {
      const fail = (err: unknown) => onError?.(err instanceof Error ? err : new Error(String(err)));
      const served: [PricePair, Plan][] = [];
      for (const pair of new Set(pairs)) {
        const legs = plan(pair);
        if (legs) served.push([pair, legs]);
        else fail(new NoChainlinkFeedError(pair, network));
      }
      if (served.length === 0) return () => undefined;

      const abort = new AbortController();
      void (async () => {
        while (!abort.signal.aborted) {
          const results = await Promise.allSettled(served.map(([pair, legs]) => read(pair, legs)));
          if (abort.signal.aborted) return;
          for (const result of results) {
            if (result.status === "rejected") {
              fail(result.reason);
              continue;
            }
            try {
              onTick(result.value);
            } catch (err) {
              logger.error("tick handler threw", { err: String(err) });
            }
          }
          await clock.sleep(pollIntervalMs, abort.signal).catch(() => undefined);
        }
      })();

      const unsubscribe: Unsubscribe = () => abort.abort();
      return unsubscribe;
    },
  };
}
