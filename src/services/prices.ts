// Settable PriceSource for the dry-run demo and tests: ticks are pushed by hand and delivered to subscribers.
import type { Clock, PriceSource } from "../shared/ports.js";
import { systemClock } from "../lib/clock.js";
import type { PricePair, PriceTick } from "../shared/schemas.js";

export interface ManualPriceSource extends PriceSource {
  /** Publishes a tick now (publishTime = clock). Returns it. */
  set(pair: PricePair, price: number, confidence?: number): PriceTick;
}

export function createManualPriceSource(clock: Clock = systemClock): ManualPriceSource {
  const ticks = new Map<PricePair, PriceTick>();
  const handlers = new Set<{ pairs: ReadonlySet<PricePair>; onTick: (tick: PriceTick) => void }>();
  return {
    set(pair, price, confidence = price * 0.001) {
      const tick: PriceTick = { pair, price, confidence, publishTime: Math.floor(clock.now() / 1000), source: "mock" };
      ticks.set(pair, tick);
      for (const h of [...handlers]) if (h.pairs.has(pair)) h.onTick(tick);
      return tick;
    },
    async latest(pair) {
      const tick = ticks.get(pair);
      if (!tick) throw new Error(`manual price source: no tick for ${pair}`);
      return tick;
    },
    subscribe(pairs, onTick) {
      const entry = { pairs: new Set(pairs), onTick };
      handlers.add(entry);
      return () => void handlers.delete(entry);
    },
  };
}
