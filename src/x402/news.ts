// Paid news / sentiment evidence (N4): the market sampler asks each configured x402 endpoint (X402_NEWS_ENDPOINTS) for items about a
// take's assets. Every item is untrusted: sanitized and length-capped here, fenced again before the labelling model sees it, and
// scored by code like any other finding (source type 'x402'). The payment is attributed to the FIRST item of a response (GraphMeta.cost),
// so a response is never counted twice. A denied payment (budget, caps) simply yields no evidence.
//
// The same purchase (`buyFromEndpoint`) backs the agent's `buy_news` tool (src/agent/tools/news.ts) during compose and review.
//
// Endpoint contract (what a seller has to speak): GET <endpoint>?symbols=HBAR,SAUCE (or ?asset=HBAR when the configured URL carries an
// `asset` parameter; an upper-case path segment like /signal/HBAR-USDC pins the endpoint to those assets) answers JSON — an array or an object holding
// `items` / `articles` / `news` / `results` / `data` — of { title|headline, summary|description|text|content, url|link, publishedAt }.
// Plain text is accepted as a single item.
import { sanitizeUntrusted } from "../agent/evidence/parse.js";
import type { Db } from "../db/client.js";
import { sha256Hex } from "../lib/hash.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock } from "../shared/ports.js";
import type { X402Client } from "./client.js";
import { endpointOf } from "./client.js";
import type { X402Cost, X402Payment, X402Quote } from "./types.js";

export interface NewsEvidence {
  content: string;
  sourceType: "x402";
  sourceRef: string;
  label?: string;
  costUsd?: number;
  cost?: X402Cost;
}

export interface PaidNewsSource {
  /** Evidence for one take, or [] when it is not due, nothing is new or the purchase was refused. */
  poll(take: { id: string; assets: readonly string[] }): Promise<NewsEvidence[]>;
}

export interface PaidNewsDeps {
  client: Pick<X402Client, "fetch">;
  endpoints: readonly string[];
  db: Db;
  clock?: Clock;
  logger?: Logger;
  /** Minimum time between two polls of one take. Default 15 minutes. */
  intervalMs?: number;
  /** Items taken from one response. Default 5. */
  maxItems?: number;
  /**
   * Assets every take is also asked about, after its own. Default ["HBAR"]: on Hedera, HBAR sentiment and the HBAR pool's regime move
   * every ecosystem token, so a SAUCE take still gets the HBAR signal (an endpoint pinned to HBAR-USDC would otherwise never be asked).
   */
  context?: readonly string[];
}

const ITEM_ARRAYS = ["items", "articles", "news", "results", "data"] as const;
const CONTENT_CHARS = 600;
const SEEN_CAP = 200;

export function parseEndpoints(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Origins of the configured endpoints: what the policy engine and the client may contact. */
export function endpointOrigins(endpoints: readonly string[]): string[] {
  const out = new Set<string>();
  for (const e of endpoints) {
    try {
      out.add(new URL(e).origin);
    } catch {
      // an unparsable entry never becomes an allowed origin
    }
  }
  return [...out];
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim().length > 0 ? v : undefined);

export interface ParsedItem {
  content: string;
  url?: string;
}

/** Items of a news response, sanitized and capped. Exported for tests. */
export function parseNewsItems(json: unknown, text: string, max = 5): ParsedItem[] {
  let raw: unknown[] = [];
  if (Array.isArray(json)) raw = json;
  else if (json && typeof json === "object") {
    for (const key of ITEM_ARRAYS) {
      const v = (json as Record<string, unknown>)[key];
      if (Array.isArray(v)) {
        raw = v;
        break;
      }
    }
    // Single-record sellers (signals, sentiment, market views: e.g. usevouch /v1/signal, pqm-agent /signal/:pair) answer one object.
    if (raw.length === 0) {
      const o = json as Record<string, unknown>;
      const record = str(o.title) ?? str(o.headline) ?? str(o.summary) ?? str(o.description) ? o : flattenRecord(o);
      if (record) raw = [record];
    }
  } else if (text.trim().length > 0) {
    raw = [text];
  }
  const items: ParsedItem[] = [];
  for (const entry of raw) {
    let parts: (string | undefined)[];
    let url: string | undefined;
    if (typeof entry === "string") parts = [entry];
    else if (entry && typeof entry === "object") {
      const o = entry as Record<string, unknown>;
      parts = [str(o.title) ?? str(o.headline), str(o.summary) ?? str(o.description) ?? str(o.text) ?? str(o.content)];
      const link = str(o.url) ?? str(o.link);
      if (link && /^https?:\/\//i.test(link)) url = link.split(/[?#]/)[0];
    } else continue;
    const content = sanitizeUntrusted(parts.filter((p): p is string => p !== undefined).join(" — "))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, CONTENT_CHARS);
    if (content.length === 0) continue;
    items.push({ content, ...(url ? { url } : {}) });
    if (items.length >= max) break;
  }
  return items;
}

export function createPaidNewsSource(deps: PaidNewsDeps): PaidNewsSource {
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("x402:news");
  const interval = deps.intervalMs ?? 15 * 60_000;
  const maxItems = deps.maxItems ?? 5;
  const context = deps.context ?? ["HBAR"];

  async function loadState(takeId: string): Promise<{ ts: number; seen: string[] }> {
    const res = await deps.db.query<{ value: { ts?: number; seen?: string[] } }>("SELECT value FROM watcher_state WHERE key = $1", [`x402:news:${takeId}`]);
    const v = res.rows[0]?.value;
    return { ts: typeof v?.ts === "number" ? v.ts : 0, seen: Array.isArray(v?.seen) ? v.seen : [] };
  }
  async function saveState(takeId: string, state: { ts: number; seen: string[] }): Promise<void> {
    await deps.db.query(
      "INSERT INTO watcher_state (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
      [`x402:news:${takeId}`, JSON.stringify({ ts: state.ts, seen: state.seen.slice(-SEEN_CAP) })],
    );
  }

  return {
    async poll(take) {
      if (deps.endpoints.length === 0 || take.assets.length === 0) return [];
      const state = await loadState(take.id);
      const now = clock.now();
      if (now - state.ts < interval) return [];
      // Stamp first: a purchase that is refused or fails is not retried until the next interval.
      await saveState(take.id, { ts: now, seen: state.seen });

      const seen = new Set(state.seen);
      const out: NewsEvidence[] = [];
      for (const endpoint of deps.endpoints) {
        const bought = await buyFromEndpoint({ client: deps.client, logger, maxItems }, endpoint, { assets: [...take.assets, ...context], takeId: take.id });
        if (!bought) continue;
        let costPending = bought.cost;
        for (const item of bought.items) {
          const key = sha256Hex(item.content);
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            content: item.content,
            sourceType: "x402",
            sourceRef: item.url ?? bought.endpoint,
            label: bought.source,
            ...(costPending ? { costUsd: costPending.usd, cost: costPending } : {}),
          });
          costPending = undefined;
        }
        // Paid but nothing new: the payment is still on the books (x402_payments, HCS); it just attaches to no finding.
      }
      await saveState(take.id, { ts: now, seen: [...seen] });
      return out;
    },
  };
}

export type NewsPurchaseOutcome = "bought" | "free" | "dry_run" | "refused" | "unavailable" | "failed";

/** One ask of one endpoint: what came back, what it cost (bought) or would cost (dry_run, refused), and why not when it failed. */
export interface NewsPurchase {
  /** Host of the endpoint ("usevouch.fly.dev"). */
  source: string;
  /** origin + path (no query string). */
  endpoint: string;
  outcome: NewsPurchaseOutcome;
  /** Sanitized, capped items (bought / free only). Still untrusted: fence them before a model reads them. */
  items: ParsedItem[];
  cost?: X402Cost;
  payment?: X402Payment;
  quote?: X402Quote;
  reason?: string;
}

const UNDERLYING: Record<string, string> = { WHBAR: "HBAR", HBARX: "HBAR", WBTC: "BTC", WETH: "ETH" };
const PINNED_SEGMENT = /^[A-Z0-9]{2,12}(?:[-_][A-Z0-9]{2,12})*$/;

/**
 * The URL that asks `endpoint` about `assets`, or undefined when the endpoint is pinned to other assets. An `asset` query parameter is
 * pointed at the first requested asset (unless it already names one of them); an upper-case path segment such as `/signal/HBAR-USDC`
 * pins the endpoint to those assets; any other endpoint gets `symbols=` (unless it has one).
 */
export function endpointFor(endpoint: string, assets: readonly string[]): URL | undefined {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return undefined;
  }
  // Wrapped and liquid-staked variants are asked about their underlying (sellers cover HBAR, not HBARX).
  const wanted = [...new Set(assets.map((a) => a.trim().toUpperCase()).filter((a) => a.length > 0).flatMap((a) => (UNDERLYING[a] ? [a, UNDERLYING[a]] : [a])))];
  if (wanted.length === 0) return undefined;
  const pinned = url.pathname
    .split("/")
    .map((s) => decodeURIComponent(s))
    .filter((s) => PINNED_SEGMENT.test(s) && /[A-Z]/.test(s))
    .flatMap((s) => s.split(/[-_]/));
  if (pinned.length > 0) return wanted.some((a) => pinned.includes(a)) ? url : undefined;
  const current = url.searchParams.get("asset");
  if (current !== null) {
    if (!wanted.includes(current.toUpperCase())) url.searchParams.set("asset", wanted[0]!);
    return url;
  }
  if (!url.searchParams.has("symbols")) url.searchParams.set("symbols", wanted.join(","));
  return url;
}

/**
 * Asks one configured endpoint about `assets` through the paying client (policy caps, allowed origins, x402_payments row and HCS
 * X402_PAYMENT envelope all apply there). Undefined when the endpoint is not about these assets or is not a URL.
 */
export async function buyFromEndpoint(
  deps: { client: Pick<X402Client, "fetch">; logger?: Logger; maxItems?: number },
  endpoint: string,
  request: { assets: readonly string[]; takeId?: string },
): Promise<NewsPurchase | undefined> {
  const logger = deps.logger ?? createLogger("x402:news");
  const url = endpointFor(endpoint, request.assets);
  if (!url) {
    logger.debug("x402 endpoint skipped: not a URL or about other assets", { assets: request.assets });
    return undefined;
  }
  const ref = endpointOf(url);
  const base = { source: url.host, endpoint: ref, items: [] as ParsedItem[] };
  const takeLog = request.takeId ? { takeId: request.takeId } : {};
  const result = await deps.client.fetch(url.href, request.takeId ? { takeId: request.takeId } : {});
  switch (result.kind) {
    case "denied": {
      const reasons = result.decision.reasons.filter((r) => r.severity !== "info");
      logger.info("paid news not bought: refused by policy", { ...takeLog, endpoint: ref, reasons: reasons.map((r) => r.rule) });
      return { ...base, outcome: "refused", quote: result.quote, reason: reasons.map((r) => `${r.rule}: ${r.message}`).join("; ") || "refused by policy" };
    }
    case "payment_required_dry_run":
      logger.info("paid news not bought: dry-run (LIVE_TX unset)", { ...takeLog, endpoint: ref, usd: result.quote.usd });
      return { ...base, outcome: "dry_run", quote: result.quote, reason: "dry-run (LIVE_TX unset): nothing was paid" };
    case "paid":
      return { ...base, outcome: "bought", items: parseNewsItems(result.json, result.body, deps.maxItems ?? 5), cost: result.cost, payment: result.payment };
    case "free":
      if (result.status >= 200 && result.status < 300) return { ...base, outcome: "free", items: parseNewsItems(result.json, result.body, deps.maxItems ?? 5) };
      logger.info("paid news unavailable", { ...takeLog, endpoint: ref, status: result.status });
      return { ...base, outcome: "unavailable", reason: `the endpoint answered ${result.status}` };
    case "payment_failed":
      logger.warn("paid news: payment failed", { ...takeLog, endpoint: ref, reason: result.reason, indeterminate: result.indeterminate });
      return { ...base, outcome: "failed", quote: result.quote, ...(result.payment ? { payment: result.payment } : {}), reason: result.indeterminate ? `${result.reason} (indeterminate: funds may have moved)` : result.reason };
    default:
      logger.info("paid news unavailable", { ...takeLog, endpoint: ref, kind: result.kind, reason: result.reason });
      return { ...base, outcome: "unavailable", reason: result.reason };
  }
}
/** A record without title/summary as one `key: value; ...` text (scalars, one nesting level), or undefined when it has none. */
function flattenRecord(o: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  const scalar = (v: unknown): string | undefined => (typeof v === "string" ? (v.trim() || undefined) : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);
  for (const [k, v] of Object.entries(o)) {
    const s = scalar(v);
    if (s !== undefined) parts.push(`${k}: ${s}`);
    else if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) {
        const s2 = scalar(v2);
        if (s2 !== undefined) parts.push(`${k}.${k2}: ${s2}`);
      }
    }
  }
  return parts.length > 0 ? parts.join("; ") : undefined;
}
