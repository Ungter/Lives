import { describe, expect, it } from "vitest";
import type { PriceSource } from "../shared/ports.js";
import type { PricePair, PriceTick } from "../shared/schemas.js";
import { PairUnavailableError, createFallbackPriceSource } from "./sources.js";

const tick = (pair: PricePair, price: number, source: PriceTick["source"]): PriceTick => ({ pair, price, confidence: 0, publishTime: 1, source });

interface FakeSource extends PriceSource {
  subs: { pairs: readonly PricePair[]; tick(t: PriceTick): void; error(e: Error): void; closed: boolean }[];
}

/** Serves `pairs`; others are unavailable (reported synchronously from subscribe, like a missing feed). */
function fakeSource(name: PriceTick["source"], pairs: readonly PricePair[], price = 1): FakeSource {
  const fake: FakeSource = {
    subs: [],
    async latest(pair) {
      if (!pairs.includes(pair)) throw new PairUnavailableError(pair, `${name} has no ${pair}`);
      return tick(pair, price, name);
    },
    subscribe(wanted, onTick, onError) {
      for (const pair of wanted) if (!pairs.includes(pair)) onError?.(new PairUnavailableError(pair, `${name} has no ${pair}`));
      const sub = { pairs: wanted, tick: onTick, error: (e: Error) => onError?.(e), closed: false };
      fake.subs.push(sub);
      return () => void (sub.closed = true);
    },
  };
  return fake;
}

describe("createFallbackPriceSource", () => {
  it("returns a single source unchanged and rejects an empty chain", () => {
    const only = fakeSource("pyth", []);
    expect(createFallbackPriceSource([only])).toBe(only);
    expect(() => createFallbackPriceSource([])).toThrow();
  });

  it("latest falls through to the next source and prefers real failures when all fail", async () => {
    const pyth = fakeSource("pyth", ["BTC/USD"]);
    const chainlink = fakeSource("chainlink", ["HBAR/USD"], 0.04);
    const source = createFallbackPriceSource([pyth, chainlink]);
    expect((await source.latest("BTC/USD")).source).toBe("pyth");
    expect((await source.latest("HBAR/USD")).source).toBe("chainlink");
    await expect(source.latest("SAUCE/USD")).rejects.toBeInstanceOf(PairUnavailableError);

    const down: PriceSource = { latest: () => Promise.reject(new Error("timeout")), subscribe: () => () => undefined };
    await expect(createFallbackPriceSource([down, fakeSource("chainlink", [])]).latest("HBAR/USD")).rejects.toThrow("timeout");
  });

  it("subscribe moves unavailable pairs down the chain, filters stale routes and forwards other errors", () => {
    const pyth = fakeSource("pyth", ["BTC/USD", "HBAR/USD"]);
    const chainlink = fakeSource("chainlink", ["HBAR/USD", "SAUCE/USD"]);
    const ticks: PriceTick[] = [];
    const errors: Error[] = [];
    const unsub = createFallbackPriceSource([pyth, chainlink]).subscribe(["BTC/USD", "HBAR/USD", "SAUCE/USD", "X/USD"], (t) => ticks.push(t), (e) => errors.push(e));

    // SAUCE and X were unavailable on pyth at subscribe time; X is unavailable everywhere.
    expect(chainlink.subs.map((s) => s.pairs)).toEqual([["SAUCE/USD"], ["X/USD"]]);
    expect(errors.map((e) => (e as PairUnavailableError).pair)).toEqual(["X/USD"]);

    // HBAR turns out unavailable on pyth later (e.g. a 403 learned on the first poll).
    pyth.subs[0]!.error(new PairUnavailableError("HBAR/USD", "not entitled"));
    expect(chainlink.subs.at(-1)!.pairs).toEqual(["HBAR/USD"]);
    pyth.subs[0]!.tick(tick("HBAR/USD", 9, "pyth")); // no longer routed to pyth: dropped
    chainlink.subs.at(-1)!.tick(tick("HBAR/USD", 0.04, "chainlink"));
    pyth.subs[0]!.tick(tick("BTC/USD", 45_000, "pyth"));
    expect(ticks.map((t) => `${t.pair}@${t.source}`)).toEqual(["HBAR/USD@chainlink", "BTC/USD@pyth"]);

    pyth.subs[0]!.error(new Error("stream down"));
    expect(errors.at(-1)?.message).toBe("stream down");

    unsub();
    expect([...pyth.subs, ...chainlink.subs].every((s) => s.closed)).toBe(true);
    pyth.subs[0]!.tick(tick("BTC/USD", 1, "pyth"));
    expect(ticks).toHaveLength(2);
  });
});
