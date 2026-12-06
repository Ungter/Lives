// Mark-to-market for tokenized stocks (N2): Pyth equity feeds when the key is entitled, else the SODAX solver quote (one unit -> USDC).
// Pyth grants are per market (see scripts/setup/doctor.ts), so entitlement is learned from the failure: a "not entitled" error parks the
// feed on the SODAX quote for `deniedTtlMs`, any other Pyth error falls back for that call only. Non-stock pairs pass straight through.
import { assetEvmAddress } from "../catalog/index.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, PriceSource, VenueAdapter } from "../shared/ports.js";
import type { Catalog, PricePair, PriceSourceName, PriceTick } from "../shared/schemas.js";

/** Pyth pair -> Hermes feed id for the catalog's stock assets (feed ids come from `npm run stocks:refresh -- --pyth`). */
export function stockFeedIds(catalog: Catalog): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of catalog.assets) if (a.kind === "stock" && a.pythFeedId) out[`${a.id}/USD`] = a.pythFeedId;
  return out;
}

export type Entitlement = "entitled" | "not_entitled" | "error";

/** Reads a Hermes price with the key, exactly like scripts/setup/doctor.ts: 200 = entitled, 403 "Not entitled" = not, anything else = error. */
export async function checkEquityEntitlement(options: { feedId: string; apiKey?: string; hermesUrl?: string; fetchImpl?: typeof fetch }): Promise<Entitlement> {
  const base = (options.hermesUrl ?? "https://hermes.pyth.network").replace(/\/$/, "");
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const res = await doFetch(`${base}/v2/updates/price/latest?ids[]=${options.feedId}&parsed=true`, {
      headers: options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) return "entitled";
    if (res.status === 403 && /not entitled/i.test(await res.text())) return "not_entitled";
    return "error";
  } catch {
    return "error";
  }
}

/** USD price of one whole stock token via the SODAX solver (swap 1 token -> USDC). Throws when SODAX cannot quote. */
export function createSodaxStockQuoter(getAdapter: () => VenueAdapter | undefined, catalog: Catalog): (assetId: string) => Promise<number> {
  return async (assetId) => {
    const adapter = getAdapter();
    const asset = catalog.assets.find((a) => a.id === assetId && a.kind === "stock");
    const usdc = catalog.assets.find((a) => a.id === "USDC");
    if (!adapter || !asset || !usdc || !assetEvmAddress(asset, catalog.network)) throw new Error(`no SODAX quote path for ${assetId}`);
    const q = await adapter.quote({ network: catalog.network, action: "swap", assetIn: assetId, assetOut: "USDC", amountIn: (10n ** BigInt(asset.decimals)).toString() });
    const price = Number(q.amountOut) / 10 ** usdc.decimals;
    if (!(price > 0)) throw new Error(`SODAX quoted ${assetId} at ${price}`);
    return price;
  };
}

export interface StockPriceDeps {
  /** Ticker ids that are tokenized stocks (the catalog's `kind: "stock"` assets). */
  stocks: ReadonlySet<string>;
  /** SODAX solver price of one whole token in USD. */
  quote: (assetId: string) => Promise<number>;
  clock?: Clock;
  logger?: Logger;
  /** How long a "not entitled" Pyth answer parks a stock on SODAX quotes. Default 10 min. */
  deniedTtlMs?: number;
  /** Poll cadence for subscribed stock pairs served by SODAX. Default 30 s. */
  pollMs?: number;
  /** Source label of the quoted ticks. Default "sodax" (also used with "saucerswap" for HTS tokens without an oracle feed). */
  source?: PriceSourceName;
}

const NOT_ENTITLED = /not entitled/i;

/** Wraps `base` (Pyth first) so stock pairs fall back to SODAX quotes. */
export function withStockPrices(base: PriceSource, deps: StockPriceDeps): PriceSource {
  const logger = deps.logger ?? createLogger("stock-prices");
  const now = (): number => (deps.clock ? deps.clock.now() : Date.now());
  const denied = new Map<string, number>();
  const ttl = deps.deniedTtlMs ?? 600_000;
  const assetOfPair = (pair: PricePair): string | undefined => {
    const id = pair.split("/")[0]?.toUpperCase();
    return id && deps.stocks.has(id) ? id : undefined;
  };

  async function latest(pair: PricePair): Promise<PriceTick> {
    const id = assetOfPair(pair);
    if (!id) return base.latest(pair);
    const parkedUntil = denied.get(pair) ?? 0;
    if (parkedUntil <= now()) {
      try {
        return await base.latest(pair);
      } catch (err) {
        const message = err instanceof Error ? `${err.name} ${err.message}` : String(err);
        if (NOT_ENTITLED.test(message)) {
          denied.set(pair, now() + ttl);
          logger.info("pyth equity feed not entitled for this key; using SODAX quotes", { pair });
        }
      }
    }
    const price = await deps.quote(id);
    return { pair, price, confidence: 0, publishTime: Math.floor(now() / 1000), source: deps.source ?? "sodax" };
  }

  return {
    latest,
    subscribe(pairs, onTick, onError) {
      const plain = pairs.filter((p) => !assetOfPair(p));
      const stockPairs = pairs.filter((p) => assetOfPair(p));
      const stops: Array<() => void> = [];
      if (plain.length > 0) stops.push(base.subscribe(plain, onTick, onError));
      if (stockPairs.length > 0) {
        const poll = async (): Promise<void> => {
          for (const pair of stockPairs) {
            try {
              onTick(await latest(pair));
            } catch (err) {
              onError?.(err instanceof Error ? err : new Error(String(err)));
            }
          }
        };
        void poll();
        const timer = setInterval(() => void poll(), deps.pollMs ?? 30_000);
        timer.unref?.();
        stops.push(() => clearInterval(timer));
      }
      return () => stops.forEach((stop) => stop());
    },
  };
}
