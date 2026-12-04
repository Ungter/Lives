// Price-source composition: an ordered fallback chain. A pair a source cannot serve (no feed, or the API key is not entitled to it)
// moves to the next source; other errors pass through, since each source handles its own transient failures (reconnect, re-poll).
import { createLogger, type Logger } from "../lib/log.js";
import type { PriceSource, Unsubscribe } from "../shared/ports.js";
import type { PricePair } from "../shared/schemas.js";

/** A source cannot serve this pair at all (no feed mapped, or no entitlement). A fallback chain moves the pair to the next source. */
export class PairUnavailableError extends Error {
  readonly pair: PricePair;
  constructor(pair: PricePair, message: string) {
    super(message);
    this.name = "PairUnavailableError";
    this.pair = pair;
  }
}

export function isPairUnavailable(err: unknown): err is PairUnavailableError {
  return err instanceof PairUnavailableError;
}

export interface FallbackPriceSourceOptions {
  logger?: Logger;
}

/** Tries `sources` in order per pair. `latest` falls through on any error; `subscribe` moves a pair on `PairUnavailableError` only. */
export function createFallbackPriceSource(sources: readonly PriceSource[], options: FallbackPriceSourceOptions = {}): PriceSource {
  const [only] = sources;
  if (!only) throw new Error("createFallbackPriceSource needs at least one source");
  if (sources.length === 1) return only;
  const logger = options.logger ?? createLogger("watcher:prices");

  return {
    async latest(pair) {
      // Report a real failure (timeout, stale round) over "this source does not carry the pair".
      let reported: unknown;
      for (const source of sources) {
        try {
          return await source.latest(pair);
        } catch (err) {
          if (reported === undefined || (isPairUnavailable(reported) && !isPairUnavailable(err))) reported = err;
        }
      }
      throw reported instanceof Error ? reported : new Error(String(reported));
    },

    subscribe(pairs, onTick, onError) {
      /** Index of the source currently serving each pair; ticks from any other source are dropped. */
      const servedBy = new Map<PricePair, number>();
      const unsubs: Unsubscribe[] = [];
      let closed = false;

      const attach = (index: number, group: readonly PricePair[]) => {
        for (const pair of group) servedBy.set(pair, index);
        const source = sources[index]!;
        unsubs.push(
          source.subscribe(
            group,
            (tick) => {
              if (!closed && servedBy.get(tick.pair) === index) onTick(tick);
            },
            (err) => {
              if (closed) return;
              if (isPairUnavailable(err) && servedBy.get(err.pair) === index && index + 1 < sources.length) {
                logger.info("price pair moved to the next source", { pair: err.pair, from: index, to: index + 1, reason: err.message });
                attach(index + 1, [err.pair]);
                return;
              }
              onError?.(err);
            },
          ),
        );
      };

      attach(0, [...new Set(pairs)]);
      return () => {
        closed = true;
        for (const unsub of unsubs.splice(0)) unsub();
      };
    },
  };
}
