// market_snapshot: current prices from the runtime's oracles (Pyth, Chainlink on Hedera, SODAX quotes for stocks). Also builds the
// MarketSnapshot handed to the Skeptic so it judges levels and sizes against today's prices instead of guessing.
import { z } from "zod";
import type { AgentTool, Clock, PriceSource } from "../../shared/ports.js";
import type { MarketSnapshot, PriceTick } from "../../shared/schemas.js";

export interface PriceLookup {
  pair: string;
  price?: number;
  source?: string;
  /** Seconds since the oracle published it. */
  ageSec?: number;
  error?: string;
}

const PAIR = /^[A-Z0-9._-]+\/[A-Z0-9._-]+$/;

/** "hbar" -> "HBAR/USD"; "SAUCE/HBAR" stays. */
export function toPair(ref: string): string {
  const up = ref.trim().toUpperCase();
  return up.includes("/") ? up : `${up}/USD`;
}

export async function lookupPrices(prices: PriceSource, refs: readonly string[], clock: Pick<Clock, "now">): Promise<PriceLookup[]> {
  const pairs = [...new Set(refs.map(toPair))].filter((p) => PAIR.test(p)).slice(0, 12);
  return Promise.all(
    pairs.map(async (pair): Promise<PriceLookup> => {
      try {
        const tick = await prices.latest(pair as PriceTick["pair"]);
        return { pair, price: tick.price, source: tick.source, ageSec: Math.max(0, Math.round(clock.now() / 1000 - tick.publishTime)) };
      } catch (err) {
        return { pair, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}

/** The MarketSnapshot of the pairs that have a price. */
export async function marketSnapshot(prices: PriceSource, refs: readonly string[], clock: Pick<Clock, "now">): Promise<MarketSnapshot> {
  const out: MarketSnapshot = { prices: {}, change24hPct: {}, liquidityUsd: {}, asOf: new Date(clock.now()).toISOString() };
  for (const pair of [...new Set(refs.map(toPair))].filter((p) => PAIR.test(p))) {
    try {
      out.prices[pair] = await prices.latest(pair as PriceTick["pair"]);
    } catch {
      // unpriced pairs stay out of the snapshot
    }
  }
  return out;
}

export function marketSnapshotTool(prices: PriceSource, clock: Pick<Clock, "now">): AgentTool<{ assets: string[] }, PriceLookup[]> {
  return {
    name: "market_snapshot",
    description:
      "Current prices from the agent's oracles (Pyth, Chainlink on Hedera). Pass assets (\"HBAR\", \"SAUCE\") for USD prices or pairs (\"HBARX/HBAR\"). Use it before judging a price level, a kill-condition threshold or a position size.",
    input: z.object({ assets: z.array(z.string().min(1).max(24)).min(1).max(12) }),
    title: ({ assets }) => `Checking prices: ${assets.slice(0, 4).join(", ")}${assets.length > 4 ? "…" : ""}`,
    run: ({ assets }) => lookupPrices(prices, assets, clock),
    summarize: (rows) => rows.map((r) => (r.price !== undefined ? `${r.pair} ${r.price}` : `${r.pair} unavailable`)).join(", "),
  };
}
