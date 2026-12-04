import { describe, expect, it } from "vitest";
import { createPublicClient, http, parseAbi } from "viem";
import { networkInfo } from "../config/networks.js";
import { createManualClock } from "../lib/clock.js";
import type { PriceTick } from "../shared/schemas.js";
import { CHAINLINK_FEEDS, NoChainlinkFeedError, StaleRoundError, createChainlinkPriceSource, type AggregatorReader } from "./chainlink.js";
import { isPairUnavailable } from "./sources.js";

const NOW_SEC = 1_800_000_000;
const HBAR = CHAINLINK_FEEDS.testnet["HBAR/USD"]!.address;
const HBARX_HBAR = CHAINLINK_FEEDS.mainnet["HBARX/HBAR"]!.address;
const HBAR_MAINNET = CHAINLINK_FEEDS.mainnet["HBAR/USD"]!.address;

function fakeReader(rounds: Record<string, { answer: bigint; updatedAt: number; decimals?: number }>) {
  const calls = { decimals: 0, latestRound: 0 };
  const reader: AggregatorReader = {
    async decimals(address) {
      calls.decimals++;
      return rounds[address]?.decimals ?? 8;
    },
    async latestRound(address) {
      calls.latestRound++;
      const round = rounds[address];
      if (!round) throw new Error(`no round for ${address}`);
      return { answer: round.answer, updatedAt: BigInt(round.updatedAt) };
    },
  };
  return { reader, calls, rounds };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("createChainlinkPriceSource", () => {
  it("reads a feed: observation time as publishTime, deviation band as confidence, decimals cached", async () => {
    const { reader, calls } = fakeReader({ [HBAR]: { answer: 4_388_949n, updatedAt: NOW_SEC - 3_600 } });
    const source = createChainlinkPriceSource({ network: "testnet", reader, clock: createManualClock(NOW_SEC * 1000) });
    const tick = await source.latest("HBAR/USD");
    expect(tick).toMatchObject({ pair: "HBAR/USD", source: "chainlink", publishTime: NOW_SEC });
    expect(tick.price).toBeCloseTo(0.04388949, 10);
    expect(tick.confidence).toBeCloseTo(0.04388949 * 0.005, 12);
    expect((await source.latest("WHBAR/USD")).pair).toBe("WHBAR/USD");
    expect(calls).toEqual({ decimals: 1, latestRound: 2 });
  });

  it("derives HBARX/USD from the exchange-rate feed times HBAR/USD on mainnet", async () => {
    const { reader } = fakeReader({
      [HBARX_HBAR]: { answer: 144_866_155n, updatedAt: NOW_SEC - 80_000 },
      [HBAR_MAINNET]: { answer: 4_388_555n, updatedAt: NOW_SEC - 45 },
    });
    const source = createChainlinkPriceSource({ network: "mainnet", reader, clock: createManualClock(NOW_SEC * 1000) });
    expect((await source.latest("HBARX/USD")).price).toBeCloseTo(1.44866155 * 0.04388555, 10);
    await expect(createChainlinkPriceSource({ network: "testnet", reader }).latest("HBARX/USD")).rejects.toBeInstanceOf(NoChainlinkFeedError);
  });

  it("rejects unknown pairs as unavailable and old rounds as stale", async () => {
    const { reader } = fakeReader({ [HBAR]: { answer: 4_388_949n, updatedAt: NOW_SEC - 90_000 } });
    const source = createChainlinkPriceSource({ network: "testnet", reader, clock: createManualClock(NOW_SEC * 1000) });
    const missing = await source.latest("SAUCE/USD").catch((e: unknown) => e);
    expect(isPairUnavailable(missing)).toBe(true);
    await expect(source.latest("HBAR/USD")).rejects.toBeInstanceOf(StaleRoundError);
  });

  it("polls subscribed pairs every interval and reports unserved pairs", async () => {
    const { reader, rounds } = fakeReader({ [HBAR]: { answer: 4_000_000n, updatedAt: NOW_SEC } });
    const clock = createManualClock(NOW_SEC * 1000);
    const source = createChainlinkPriceSource({ network: "testnet", reader, clock, pollIntervalMs: 15_000 });
    const ticks: PriceTick[] = [];
    const errors: Error[] = [];
    const unsub = source.subscribe(["HBAR/USD", "SAUCE/USD"], (t) => ticks.push(t), (e) => errors.push(e));
    expect(errors[0]).toBeInstanceOf(NoChainlinkFeedError);
    await until(() => ticks.length === 1);
    rounds[HBAR] = { answer: 4_100_000n, updatedAt: NOW_SEC + 10 };
    clock.advance(15_000);
    await until(() => ticks.length === 2);
    expect(ticks.map((t) => [t.price, t.publishTime])).toEqual([
      [0.04, NOW_SEC],
      [0.041, NOW_SEC + 15],
    ]);
    unsub();
    clock.advance(15_000);
    await new Promise((r) => setTimeout(r, 20));
    expect(ticks).toHaveLength(2);
  });
});

// Live read-only check of the proxy map against Hedera JSON-RPC: LIVE_READ=1
describe.skipIf(!process.env.LIVE_READ)("Chainlink live read", () => {
  const abi = parseAbi(["function description() view returns (string)"]);
  for (const network of ["testnet", "mainnet"] as const) {
    it(`every ${network} proxy reports its pair and HBAR/USD is fresh`, async () => {
      const rpc = createPublicClient({ transport: http(networkInfo(network).defaultRpcUrl, { retryCount: 2 }) });
      for (const [pair, { address }] of Object.entries(CHAINLINK_FEEDS[network])) {
        const description = await rpc.readContract({ address, abi, functionName: "description" });
        expect(description.replace(/\s+/g, "").replace(/ExchangeRate$/i, "").toUpperCase(), pair).toBe(pair);
      }
      const tick = await createChainlinkPriceSource({ network, rpc, maxRoundAgeSec: 3_600 }).latest("HBAR/USD");
      expect(tick.price).toBeGreaterThan(0);
    }, 60_000);
  }
});
