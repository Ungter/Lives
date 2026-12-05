// Polymarket CLI (N12). Read-only and dry: it never places an order, never moves money.
//   npm run poly -- search "<query>" [--all]               live Gamma read; the markets that pass the filters (--all also lists the rejected, with reasons)
//   npm run poly -- forecast --dry --market <id> [--event "<question>"] [--side yes|no] [--p 0.62] [--float 20]
//                                                         price-blind forecast (model, or --p), live CLOB book read, edge and Kelly size; sends nothing
//   npm run poly -- geoblock                              live read of polymarket.com/api/geoblock (exit 2 when blocked)
//   npm run poly -- float [--settled N] [--reserved N] [--pending-in N] [--pending-out N] [--scheduled]   what the float manager would do
//   npm run poly -- supported                             live read of the Bridge API's supported Polygon stable deposit assets (minimums)
import { pathToFileURL } from "node:url";
import { loadEnv, type Env } from "../config/env.js";
import { createLlmClient } from "../llm/index.js";
import { systemClock } from "../lib/clock.js";
import { createClobReader } from "./clob.js";
import { floatConfigFromEnv } from "./config.js";
import { MAX_KELLY_K, evaluateEdge, sizeOrder } from "./edge.js";
import { checkGeoblock } from "./eligibility.js";
import { createPolyBridgeClient } from "./bridge.js";
import { forecastProbability } from "./forecast.js";
import { applyFilters, createGammaClient } from "./gamma.js";
import { planFloat, targetUsd, validateFloatConfig } from "./float.js";
import { bestAsk, bestBid, type PolyOutcome } from "./types.js";
import type { LlmClient } from "../shared/ports.js";

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
}

export interface CliDeps {
  env?: Env;
  fetchImpl?: typeof fetch;
  llm?: LlmClient;
  now?: () => number;
}

interface Parsed {
  command?: string;
  positional: string[];
  flags: Record<string, string | true>;
}

export function parseCliArgs(argv: readonly string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const next = argv[i + 1];
        // A value follows unless the next token is another flag (or there is none).
        if (next !== undefined && !next.startsWith("--") && !["dry", "all", "scheduled"].includes(a.slice(2))) {
          flags[a.slice(2)] = next;
          i++;
        } else flags[a.slice(2)] = true;
      }
    } else positional.push(a);
  }
  const [command, ...rest] = positional;
  return { ...(command ? { command } : {}), positional: rest, flags };
}

export const CLI_USAGE = `usage: npm run poly -- <command>
  search "<query>" [--all]
  forecast --dry --market <id> [--event "<question>"] [--side yes|no] [--p 0.62] [--float 20]
  geoblock
  float [--settled N] [--reserved N] [--pending-in N] [--pending-out N] [--scheduled]
  supported
`;

const json = (v: unknown): string => JSON.stringify(v, null, 2);
const num = (v: string | true | undefined, name: string): number | undefined => {
  if (v === undefined) return undefined;
  const n = typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new Error(`--${name} needs a number`);
  return n;
};

export async function runPolyCli(argv: readonly string[], io: CliIo, deps: CliDeps = {}): Promise<number> {
  const p = parseCliArgs(argv);
  const env = deps.env ?? loadEnv();
  const now = deps.now ?? (() => systemClock.now());
  const fetchImpl = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {};
  try {
    switch (p.command) {
      case "search": {
        const query = p.positional.join(" ").trim();
        if (!query) throw new Error("search needs a query");
        const gamma = createGammaClient({ baseUrl: env.POLYMARKET_GAMMA_URL, ...fetchImpl });
        const all = await gamma.search(query);
        const { kept, rejected } = applyFilters(all, { minLiquidityUsd: env.POLY_MIN_LIQUIDITY_USD, maxSpread: env.POLY_MAX_SPREAD, minDays: env.POLY_MIN_DAYS, maxDays: env.POLY_MAX_DAYS, now: now() });
        io.out(json({ query, found: all.length, kept: kept.map((m) => ({ id: m.id, question: m.question, endDate: m.endDate, resolutionSource: m.resolutionSource, liquidityUsd: Math.round(m.liquidityUsd), spread: m.spread })), ...(p.flags.all ? { rejected } : { rejectedCount: rejected.length }) }));
        return 0;
      }
      case "forecast": {
        if (!p.flags.dry) throw new Error("forecast is read-only: pass --dry (this CLI never places orders)");
        const marketId = typeof p.flags.market === "string" ? p.flags.market : undefined;
        if (!marketId) throw new Error("forecast needs --market <gamma id>");
        const gamma = createGammaClient({ baseUrl: env.POLYMARKET_GAMMA_URL, ...fetchImpl });
        const market = await gamma.getMarket(marketId);
        if (!market) throw new Error(`market ${marketId} not found or not a Yes/No market`);
        const side: PolyOutcome = p.flags.side === "no" ? "no" : "yes";
        const event = { question: typeof p.flags.event === "string" ? p.flags.event : market.question, side };
        const manual = num(p.flags.p, "p");
        const forecast =
          manual !== undefined
            ? { p: Math.min(0.99, Math.max(0.01, manual)), confidence: "medium" as const, rationale: "manual --p" }
            : await forecastProbability({ llm: deps.llm ?? createLlmClient({ env }) }, { market, event, now: now() });
        // The book is read only AFTER the forecast: the model never sees it.
        const clob = createClobReader({ baseUrl: env.POLYMARKET_CLOB_URL, ...fetchImpl });
        const [yes, no] = await Promise.all([clob.getBook(market.yesTokenId), clob.getBook(market.noTokenId)]);
        const edge = evaluateEdge({ p: forecast.p, yesAsk: bestAsk(yes), noAsk: bestAsk(no), minEdge: env.POLY_MIN_EDGE, feeRate: env.POLY_FEE_RATE });
        const floatUsd = num(p.flags.float, "float") ?? env.POLY_FLOAT_CEILING_USD;
        const side0 = edge.best;
        const size = side0
          ? sizeOrder({ p: side0.p, price: side0.ask, feeRate: env.POLY_FEE_RATE, minEdge: env.POLY_MIN_EDGE, k: Math.min(env.POLY_KELLY_K, MAX_KELLY_K), bankrollUsd: floatUsd, floatUsd, takeRemainingUsd: env.POLY_TAKE_BUDGET_USD, dayRemainingUsd: env.POLY_DAILY_BUDGET_USD, ceilingRemainingUsd: env.POLY_FLOAT_CEILING_USD, minShares: market.minOrderSize })
          : undefined;
        io.out(json({ dryRun: true, market: { id: market.id, question: market.question, endDate: market.endDate }, forecast: { pYes: forecast.p, confidence: forecast.confidence, rationale: forecast.rationale }, book: { yesBid: bestBid(yes), yesAsk: bestAsk(yes), noBid: bestBid(no), noAsk: bestAsk(no) }, edge: { yes: edge.yes?.edge, no: edge.no?.edge, minEdge: env.POLY_MIN_EDGE, trade: side0?.outcome ?? null }, size: size ?? null }));
        return 0;
      }
      case "geoblock": {
        const res = await checkGeoblock({ url: env.POLYMARKET_GEOBLOCK_URL, ...fetchImpl, now });
        io.out(json({ ...res, enabled: env.POLYMARKET_ENABLED, featureOn: env.POLYMARKET_ENABLED && res.eligible }));
        return res.eligible ? 0 : 2;
      }
      case "float": {
        const cfg = floatConfigFromEnv(env);
        const invalid = validateFloatConfig(cfg);
        const state = { settledUsd: num(p.flags.settled, "settled") ?? 0, reservedUsd: num(p.flags.reserved, "reserved") ?? 0, pendingInUsd: num(p.flags["pending-in"], "pending-in") ?? 0, pendingOutUsd: num(p.flags["pending-out"], "pending-out") ?? 0 };
        const action = planFloat(state, cfg, { scheduled: p.flags.scheduled === true });
        io.out(json({ config: { ...cfg, targetUsd: targetUsd(cfg), route: env.POLY_SODAX_ROUTE, depositWalletConfigured: Boolean(env.POLYMARKET_DEPOSIT_WALLET) }, ...(invalid ? { configProblem: invalid } : {}), state, action, note: "dry plan only; nothing is sent" }));
        return invalid ? 1 : 0;
      }
      case "supported": {
        const assets = await createPolyBridgeClient({ baseUrl: env.POLYMARKET_BRIDGE_URL, ...fetchImpl }).supportedAssets();
        io.out(json({ polygonStable: assets.filter((a) => a.chainId === "137" && /usd/i.test(a.symbol)), total: assets.length }));
        return 0;
      }
      default:
        io.err(CLI_USAGE);
        return p.command ? 1 : 0;
    }
  } catch (err) {
    io.err(`poly: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runPolyCli(process.argv.slice(2), { out: (t) => process.stdout.write(`${t}\n`), err: (t) => process.stderr.write(t) }).then((code) => process.exit(code));
}
