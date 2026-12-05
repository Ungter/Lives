// Gamma API (market search) and the market filters of PROPOSAL 6.19 step 1. Read-only, public, no key. The model never sees an id that is not
// in the result of `searchMarkets` (forecast.ts builds its enum from it).
import { z } from "zod";
import { fetchJson } from "../lib/http.js";
import type { PolyMarket } from "./types.js";

export const GAMMA_DEFAULT_URL = "https://gamma-api.polymarket.com";

/** Gamma returns arrays as JSON strings ("[\"Yes\",\"No\"]"); both spellings are accepted. */
const jsonArray = z.preprocess((v) => {
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return undefined;
    }
  }
  return v;
}, z.array(z.unknown()).optional());

const num = z.preprocess((v) => (v === null || v === "" || v === undefined ? undefined : Number(v)), z.number().finite().optional());

export const GammaMarketSchema = z
  .object({
    id: z.union([z.string(), z.number()]).transform(String),
    question: z.string().default(""),
    conditionId: z.string().default(""),
    slug: z.string().default(""),
    description: z.string().default(""),
    resolutionSource: z.string().nullish().transform((v) => v ?? ""),
    endDate: z.string().nullish().transform((v) => v ?? undefined),
    liquidity: num,
    liquidityNum: num,
    volume: num,
    volumeNum: num,
    bestBid: num,
    bestAsk: num,
    spread: num,
    outcomes: jsonArray,
    clobTokenIds: jsonArray,
    active: z.boolean().nullish(),
    closed: z.boolean().nullish(),
    acceptingOrders: z.boolean().nullish(),
    enableOrderBook: z.boolean().nullish(),
    negRisk: z.boolean().nullish(),
    orderPriceMinTickSize: num,
    orderMinSize: num,
  })
  .passthrough();

/** Normalizes one Gamma market; undefined when it is not a binary Yes/No market with two CLOB tokens. */
export function parseGammaMarket(raw: unknown): PolyMarket | undefined {
  const parsed = GammaMarketSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const m = parsed.data;
  const outcomes = (m.outcomes ?? []).map((o) => String(o).toLowerCase());
  const tokens = (m.clobTokenIds ?? []).map(String);
  if (outcomes.length !== 2 || tokens.length !== 2 || !m.conditionId) return undefined;
  const yesIndex = outcomes.indexOf("yes");
  const noIndex = outcomes.indexOf("no");
  if (yesIndex < 0 || noIndex < 0) return undefined; // team-vs-team and scalar markets are out of scope
  return {
    id: m.id,
    conditionId: m.conditionId,
    question: m.question,
    slug: m.slug,
    description: m.description,
    resolutionSource: m.resolutionSource.trim(),
    endDate: m.endDate,
    liquidityUsd: m.liquidityNum ?? m.liquidity ?? 0,
    volumeUsd: m.volumeNum ?? m.volume ?? 0,
    bestBid: m.bestBid,
    bestAsk: m.bestAsk,
    spread: m.spread ?? (m.bestBid !== undefined && m.bestAsk !== undefined ? m.bestAsk - m.bestBid : undefined),
    yesTokenId: tokens[yesIndex]!,
    noTokenId: tokens[noIndex]!,
    negRisk: m.negRisk === true,
    tickSize: m.orderPriceMinTickSize ?? 0.01,
    minOrderSize: m.orderMinSize ?? 5,
    acceptingOrders: m.acceptingOrders !== false && m.enableOrderBook !== false && m.active !== false,
    closed: m.closed === true,
  };
}

export interface MarketFilters {
  minLiquidityUsd: number;
  maxSpread: number;
  minDays: number;
  maxDays: number;
  /** Time reference, epoch ms. */
  now: number;
}

export interface RejectedMarket {
  id: string;
  question: string;
  reason: string;
}

/** Days until the market ends; undefined without a parseable end date. */
export function daysToResolution(market: PolyMarket, now: number): number | undefined {
  if (!market.endDate) return undefined;
  const t = Date.parse(market.endDate);
  return Number.isNaN(t) ? undefined : (t - now) / 86_400_000;
}

/** Liquidity, spread, time to resolution and a stated resolution source (PROPOSAL 6.19). Anything unknown fails: no spread, no end date, no source. */
export function filterMarket(market: PolyMarket, f: MarketFilters): string | undefined {
  if (market.closed) return "market is closed";
  if (!market.acceptingOrders) return "market is not accepting orders";
  if (market.liquidityUsd < f.minLiquidityUsd) return `liquidity $${market.liquidityUsd.toFixed(0)} is below $${f.minLiquidityUsd}`;
  if (market.spread === undefined) return "no spread quoted";
  if (market.spread > f.maxSpread) return `spread ${market.spread.toFixed(3)} is above ${f.maxSpread}`;
  const days = daysToResolution(market, f.now);
  if (days === undefined) return "no resolution date";
  if (days < f.minDays) return `resolves in ${days.toFixed(1)} days (minimum ${f.minDays})`;
  if (days > f.maxDays) return `resolves in ${days.toFixed(0)} days (maximum ${f.maxDays})`;
  if (market.resolutionSource.length === 0) return "no clear resolution source";
  return undefined;
}

export function applyFilters(markets: readonly PolyMarket[], filters: MarketFilters): { kept: PolyMarket[]; rejected: RejectedMarket[] } {
  const kept: PolyMarket[] = [];
  const rejected: RejectedMarket[] = [];
  for (const m of markets) {
    const reason = filterMarket(m, filters);
    if (reason) rejected.push({ id: m.id, question: m.question, reason });
    else kept.push(m);
  }
  return { kept, rejected };
}

const SearchSchema = z.object({
  events: z
    .array(z.object({ markets: z.array(z.unknown()).nullish() }).passthrough())
    .nullish()
    .transform((v) => v ?? []),
});

export interface GammaClient {
  /** Active markets matching a text query (public-search), deduplicated by id. */
  search(query: string, options?: { limit?: number }): Promise<PolyMarket[]>;
  getMarket(id: string): Promise<PolyMarket | undefined>;
  /** Raw market, for resolution fields (`closed`, `outcomePrices`, `umaResolutionStatus`). */
  getRaw(id: string): Promise<Record<string, unknown> | undefined>;
}

export function createGammaClient(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}): GammaClient {
  const base = (options.baseUrl ?? GAMMA_DEFAULT_URL).replace(/\/$/, "");
  const http = { ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), timeoutMs: 10_000 };
  return {
    async search(query, opts = {}) {
      const q = query.trim().slice(0, 200);
      if (q.length === 0) return [];
      const url = `${base}/public-search?${new URLSearchParams({ q, limit_per_type: String(opts.limit ?? 10), events_status: "active", keep_closed_markets: "0" })}`;
      const body = SearchSchema.parse(await fetchJson<unknown>(url, http));
      const seen = new Set<string>();
      const out: PolyMarket[] = [];
      for (const event of body.events) {
        for (const raw of event.markets ?? []) {
          const m = parseGammaMarket(raw);
          if (m && !seen.has(m.id)) {
            seen.add(m.id);
            out.push(m);
          }
        }
      }
      return out;
    },
    async getRaw(id) {
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return undefined;
      try {
        const raw = await fetchJson<unknown>(`${base}/markets/${encodeURIComponent(id)}`, http);
        return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
      } catch {
        return undefined;
      }
    },
    async getMarket(id) {
      const raw = await this.getRaw(id);
      return raw ? parseGammaMarket(raw) : undefined;
    },
  };
}
