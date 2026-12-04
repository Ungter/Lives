// Pyth Hermes PriceSource: SSE streaming with reconnect + backoff, and a polling fallback while the stream is down.
import { HermesClient } from "@pythnetwork/hermes-client";
import { z } from "zod";
import type { Env } from "../config/env.js";
import { createLogger, type Logger } from "../lib/log.js";
import { systemClock } from "../lib/clock.js";
import type { Clock, PriceSource, Unsubscribe } from "../shared/ports.js";
import { PriceTickSchema, type PricePair, type PriceTick } from "../shared/schemas.js";
import { feedIdFor, pairsForFeed } from "./feeds.js";

/** One parsed Hermes price entry (`parsed[]` of a PriceUpdate). */
const ParsedFeedSchema = z.object({
  id: z.string(),
  price: z.object({ price: z.string(), conf: z.string(), expo: z.number().int(), publish_time: z.number().int() }),
});
export type ParsedFeed = z.infer<typeof ParsedFeedSchema>;
const UpdateSchema = z.object({ parsed: z.array(ParsedFeedSchema).nullish() });

export interface HermesStream {
  close(): void;
}

/** The two Hermes capabilities the price source needs; the real client is adapted by `hermesAdapter`, tests pass a fake. */
export interface HermesLike {
  latest(ids: readonly string[]): Promise<ParsedFeed[]>;
  openStream(
    ids: readonly string[],
    handlers: { onFeeds(feeds: ParsedFeed[]): void; onError(err: Error): void },
  ): Promise<HermesStream>;
}

/** Wraps `@pythnetwork/hermes-client` (REST for latest, EventSource for the stream). */
export function hermesAdapter(client: HermesClient): HermesLike {
  return {
    async latest(ids) {
      const update = UpdateSchema.parse(await client.getLatestPriceUpdates([...ids], { parsed: true, ignoreInvalidPriceIds: true }));
      return update.parsed ?? [];
    },
    async openStream(ids, handlers) {
      const source = await client.getPriceUpdatesStream([...ids], { parsed: true, ignoreInvalidPriceIds: true });
      source.onmessage = (event: MessageEvent) => {
        try {
          const update = UpdateSchema.parse(JSON.parse(String(event.data)));
          if (update.parsed?.length) handlers.onFeeds(update.parsed);
        } catch (err) {
          handlers.onError(err instanceof Error ? err : new Error(String(err)));
        }
      };
      source.onerror = (event: Event) => handlers.onError(new Error(`pyth stream error${"message" in event ? `: ${String((event as { message?: unknown }).message)}` : ""}`));
      return { close: () => source.close() };
    },
  };
}

/** price * 10^expo with the integer mantissa kept exact until the final scaling. Returns undefined for non-positive or non-finite. */
export function scalePythValue(mantissa: string, expo: number): number | undefined {
  const value = Number(mantissa) * 10 ** expo;
  return Number.isFinite(value) ? value : undefined;
}

export function feedToTick(pair: PricePair, feed: ParsedFeed): PriceTick {
  const price = scalePythValue(feed.price.price, feed.price.expo);
  const confidence = scalePythValue(feed.price.conf, feed.price.expo);
  if (price === undefined || price <= 0 || confidence === undefined) throw new Error(`pyth: unusable price for ${pair}`);
  return PriceTickSchema.parse({ pair, price, confidence: Math.abs(confidence), publishTime: Math.max(0, feed.price.publish_time), source: "pyth" });
}

export interface PythPriceSourceOptions {
  /** Hermes REST/SSE base. Default env.PYTH_HERMES_URL. */
  url?: string;
  apiKey?: string;
  /** Replaces the real client (tests). */
  hermes?: HermesLike;
  /** Extra or overriding pair -> feed ID entries (e.g. from the catalog). */
  feedIds?: Readonly<Record<string, string>>;
  /** Poll cadence while the stream is down. Default 5s. */
  pollIntervalMs?: number;
  /** Reconnect backoff: base doubles up to max. Defaults 1s / 30s. */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Set false to poll only (no SSE). */
  streaming?: boolean;
  clock?: Clock;
  logger?: Logger;
}

export function pythOptionsFromEnv(env: Pick<Env, "PYTH_HERMES_URL" | "PYTH_API_KEY">): PythPriceSourceOptions {
  return { url: env.PYTH_HERMES_URL, apiKey: env.PYTH_API_KEY };
}

export class NoFeedError extends Error {
  readonly pair: string;
  constructor(pair: string) {
    super(`no Pyth feed configured for ${pair}`);
    this.name = "NoFeedError";
    this.pair = pair;
  }
}

export function createPythPriceSource(options: PythPriceSourceOptions = {}): PriceSource {
  const {
    url = "https://hermes.pyth.network",
    apiKey,
    feedIds = {},
    pollIntervalMs = 5_000,
    reconnectBaseMs = 1_000,
    reconnectMaxMs = 30_000,
    streaming = true,
    clock = systemClock,
    logger = createLogger("watcher:pyth"),
  } = options;
  const hermes = options.hermes ?? hermesAdapter(new HermesClient(url, { accessToken: apiKey }));

  function resolve(pairs: readonly PricePair[]): { ids: string[]; missing: PricePair[] } {
    const ids = new Set<string>();
    const missing: PricePair[] = [];
    for (const pair of pairs) {
      const id = feedIdFor(pair, feedIds);
      if (id === undefined) missing.push(pair);
      else ids.add(id);
    }
    return { ids: [...ids], missing };
  }

  /** Ticks for every requested pair served by the returned feeds. */
  function ticksFrom(feeds: readonly ParsedFeed[], wanted: ReadonlySet<PricePair>): PriceTick[] {
    const out: PriceTick[] = [];
    for (const feed of feeds) {
      for (const pair of pairsForFeed(feed.id, feedIds)) {
        if (!wanted.has(pair)) continue;
        try {
          out.push(feedToTick(pair, feed));
        } catch (err) {
          logger.warn("dropping unusable price", { pair, err: String(err) });
        }
      }
    }
    return out;
  }

  return {
    async latest(pair) {
      const id = feedIdFor(pair, feedIds);
      if (id === undefined) throw new NoFeedError(pair);
      const feeds = await hermes.latest([id]);
      const tick = ticksFrom(feeds, new Set([pair]))[0];
      if (!tick) throw new Error(`pyth: no price returned for ${pair}`);
      return tick;
    },

    subscribe(pairs, onTick, onError) {
      const wanted = new Set(pairs);
      const { ids, missing } = resolve(pairs);
      for (const pair of missing) onError?.(new NoFeedError(pair));
      if (ids.length === 0) return () => undefined;

      const abort = new AbortController();
      const lastPublish = new Map<PricePair, number>();
      let closeStream: (() => void) | undefined;

      const emit = (feeds: readonly ParsedFeed[]) => {
        if (abort.signal.aborted) return;
        for (const tick of ticksFrom(feeds, wanted)) {
          // Polling re-reads the same update; stream and poll can interleave. Only forward newer publish times.
          if (tick.publishTime <= (lastPublish.get(tick.pair) ?? -1)) continue;
          lastPublish.set(tick.pair, tick.publishTime);
          try {
            onTick(tick);
          } catch (err) {
            logger.error("tick handler threw", { err: String(err) });
          }
        }
      };
      const fail = (err: unknown) => onError?.(err instanceof Error ? err : new Error(String(err)));

      /** Resolves when the stream ends or errors (or the subscription is cancelled). */
      const streamOnce = async (): Promise<boolean> => {
        let received = false;
        return new Promise<boolean>((done) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            closeStream?.();
            closeStream = undefined;
            done(received);
          };
          abort.signal.addEventListener("abort", finish, { once: true });
          hermes
            .openStream(ids, {
              onFeeds: (feeds) => {
                received = true;
                emit(feeds);
              },
              onError: (err) => {
                fail(err);
                finish();
              },
            })
            .then((stream) => {
              if (finished) stream.close();
              else closeStream = () => stream.close();
            })
            .catch((err: unknown) => {
              fail(err);
              finish();
            });
        });
      };

      const pollOnce = async () => {
        try {
          emit(await hermes.latest(ids));
        } catch (err) {
          fail(err);
        }
      };

      /** Polls until `ms` elapsed (the reconnect backoff), so prices keep flowing while the stream is down. */
      const pollFor = async (ms: number) => {
        const until = clock.now() + ms;
        await pollOnce();
        while (!abort.signal.aborted) {
          const remaining = until - clock.now();
          if (remaining <= 0) return;
          await clock.sleep(Math.min(pollIntervalMs, remaining), abort.signal).catch(() => undefined);
          if (abort.signal.aborted || until - clock.now() <= 0) return;
          await pollOnce();
        }
      };

      void (async () => {
        let attempt = 0;
        while (!abort.signal.aborted) {
          if (streaming) {
            const received = await streamOnce();
            if (abort.signal.aborted) return;
            attempt = received ? 0 : attempt + 1;
          } else {
            attempt = 0;
          }
          const delay = streaming ? Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** Math.max(0, attempt - 1)) : pollIntervalMs;
          await pollFor(delay);
        }
      })();

      const unsubscribe: Unsubscribe = () => {
        abort.abort();
        closeStream?.();
      };
      return unsubscribe;
    },
  };
}
