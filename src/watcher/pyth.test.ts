import { describe, expect, it } from "vitest";
import { HermesClient } from "@pythnetwork/hermes-client";
import { PYTH_FEED_IDS, feedIdFor, pairsForFeed } from "./feeds.js";
import { loadEnv } from "../config/env.js";
import { NotEntitledError, createPythPriceSource, notEntitledFeed, pythOptionsFromEnv, feedToTick, scalePythValue, type HermesLike, type ParsedFeed } from "./pyth.js";
import { isPairUnavailable } from "./sources.js";
import type { PriceTick } from "../shared/schemas.js";

const HBAR = PYTH_FEED_IDS["HBAR/USD"]!;
const BTC = PYTH_FEED_IDS["BTC/USD"]!;
/** The error HermesClient throws when one requested feed is outside the key's grants (body as Hermes sends it). */
const notEntitled = (id: string) =>
  new Error(`HTTP error! status: 403, body: Not entitled: feed ${id} (no grant accepts this feed (asset type 'crypto', instrument type 'spot'))`);
const feed = (id: string, price: string, publish: number, expo = -8, conf = "100000"): ParsedFeed => ({
  id,
  price: { price, conf, expo, publish_time: publish },
});

const until = async (cond: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

interface FakeHermes extends HermesLike {
  streams: { push(feeds: ParsedFeed[]): void; fail(): void; closed: boolean }[];
  latestCalls: number;
  setLatest(feeds: ParsedFeed[]): void;
  failStream: boolean;
}

function fakeHermes(initial: ParsedFeed[] = []): FakeHermes {
  let current = initial;
  const fake: FakeHermes = {
    streams: [],
    latestCalls: 0,
    failStream: false,
    setLatest: (f) => void (current = f),
    async latest() {
      fake.latestCalls++;
      return current;
    },
    async openStream(_ids, handlers) {
      if (fake.failStream) throw new Error("stream down");
      const stream = {
        closed: false,
        push: (feeds: ParsedFeed[]) => handlers.onFeeds(feeds),
        fail: () => handlers.onError(new Error("boom")),
      };
      fake.streams.push(stream);
      return { close: () => void (stream.closed = true) };
    },
  };
  return fake;
}

describe("feeds", () => {
  it("maps pairs, aliases and reverse lookups", () => {
    expect(feedIdFor("HBAR/USD")).toBe(HBAR);
    expect(feedIdFor("WHBAR/USD")).toBe(HBAR);
    expect(feedIdFor("SAUCE/USD")).toBeUndefined();
    expect(feedIdFor("SAUCE/USD", { "SAUCE/USD": "0xABCD" })).toBe("abcd");
    expect(pairsForFeed(`0x${HBAR}`).sort()).toEqual(["HBAR/USD", "WHBAR/USD"]);
  });
});

describe("price scaling", () => {
  it("applies the exponent", () => {
    expect(scalePythValue("2345678", -8)).toBeCloseTo(0.02345678, 12);
    expect(feedToTick("HBAR/USD", feed(HBAR, "2345678", 1_700_000_000))).toMatchObject({ price: 0.02345678, confidence: 0.001, source: "pyth" });
  });
  it("rejects non-positive prices", () => {
    expect(() => feedToTick("HBAR/USD", feed(HBAR, "0", 1))).toThrow();
    expect(() => feedToTick("HBAR/USD", feed(HBAR, "-5", 1))).toThrow();
  });
});

describe("createPythPriceSource", () => {
  it("latest returns a tick and rejects unknown pairs", async () => {
    const source = createPythPriceSource({ hermes: fakeHermes([feed(HBAR, "9000000", 100)]) });
    expect((await source.latest("HBAR/USD")).price).toBeCloseTo(0.09, 10);
    expect((await source.latest("WHBAR/USD")).pair).toBe("WHBAR/USD");
    await expect(source.latest("SAUCE/USD")).rejects.toThrow(/no Pyth feed/);
  });

  it("streams ticks, ignores older publish times and stops after unsubscribe", async () => {
    const hermes = fakeHermes();
    const source = createPythPriceSource({ hermes, pollIntervalMs: 5, reconnectBaseMs: 5 });
    const ticks: PriceTick[] = [];
    const unsub = source.subscribe(["HBAR/USD"], (t) => ticks.push(t));
    await until(() => hermes.streams.length === 1);
    hermes.streams[0]!.push([feed(HBAR, "9000000", 100)]);
    hermes.streams[0]!.push([feed(HBAR, "9100000", 100)]); // same publish time: dropped
    hermes.streams[0]!.push([feed(HBAR, "9200000", 101)]);
    expect(ticks.map((t) => t.publishTime)).toEqual([100, 101]);
    unsub();
    await until(() => hermes.streams[0]!.closed);
    hermes.streams[0]!.push([feed(HBAR, "9300000", 102)]);
    expect(ticks).toHaveLength(2);
  });

  it("falls back to polling and reconnects after a stream error", async () => {
    const hermes = fakeHermes([feed(HBAR, "9000000", 200)]);
    const errors: Error[] = [];
    const source = createPythPriceSource({ hermes, pollIntervalMs: 5, reconnectBaseMs: 30 });
    const ticks: PriceTick[] = [];
    const unsub = source.subscribe(["HBAR/USD"], (t) => ticks.push(t), (e) => errors.push(e));
    await until(() => hermes.streams.length === 1);
    hermes.streams[0]!.fail();
    await until(() => ticks.length === 1); // polled while the stream is down
    expect(errors.length).toBeGreaterThan(0);
    hermes.setLatest([feed(HBAR, "9500000", 201)]);
    await until(() => ticks.length === 2);
    await until(() => hermes.streams.length === 2); // reconnected
    hermes.streams[1]!.push([feed(HBAR, "9600000", 202)]);
    expect(ticks.at(-1)?.publishTime).toBe(202);
    unsub();
  });

  it("keeps polling when the stream cannot open", async () => {
    const hermes = fakeHermes([feed(HBAR, "9000000", 300)]);
    hermes.failStream = true;
    const source = createPythPriceSource({ hermes, pollIntervalMs: 5, reconnectBaseMs: 20 });
    const ticks: PriceTick[] = [];
    const unsub = source.subscribe(["HBAR/USD"], (t) => ticks.push(t));
    await until(() => ticks.length === 1);
    unsub();
  });

  it("polling-only mode never opens a stream", async () => {
    const hermes = fakeHermes([feed(HBAR, "9000000", 400)]);
    const source = createPythPriceSource({ hermes, streaming: false, pollIntervalMs: 5 });
    const ticks: PriceTick[] = [];
    const unsub = source.subscribe(["HBAR/USD"], (t) => ticks.push(t));
    await until(() => ticks.length === 1);
    expect(hermes.streams).toHaveLength(0);
    unsub();
  });

  it("reports pairs without a feed", () => {
    const errors: Error[] = [];
    const unsub = createPythPriceSource({ hermes: fakeHermes() }).subscribe(["SAUCE/USD"], () => undefined, (e) => errors.push(e));
    expect(errors[0]?.message).toMatch(/SAUCE\/USD/);
    expect(isPairUnavailable(errors[0])).toBe(true);
    unsub();
  });

  it("parses the feed out of a Hermes not-entitled error", () => {
    expect(notEntitledFeed(notEntitled(`0x${HBAR.toUpperCase()}`))).toBe(HBAR);
    expect(notEntitledFeed(new Error("HTTP error! status: 401"))).toBeUndefined();
  });

  it("drops feeds the key is not entitled to and keeps streaming the rest", async () => {
    const base = fakeHermes([feed(BTC, "4500000000000", 500)]);
    const opened: string[][] = [];
    const deny = (ids: readonly string[]) => {
      if (ids.includes(HBAR)) throw notEntitled(HBAR);
    };
    const hermes: HermesLike = {
      latest: async (ids) => (deny(ids), base.latest(ids)),
      openStream: async (ids, handlers) => (opened.push([...ids]), deny(ids), base.openStream(ids, handlers)),
    };
    const source = createPythPriceSource({ hermes, pollIntervalMs: 5, reconnectBaseMs: 5 });
    const ticks: PriceTick[] = [];
    const errors: Error[] = [];
    const unsub = source.subscribe(["HBAR/USD", "WHBAR/USD", "BTC/USD"], (t) => ticks.push(t), (e) => errors.push(e));
    await until(() => ticks.length === 1 && opened.length === 1);
    expect(opened[0]).toEqual([BTC]); // the stream opens with the entitled feeds only
    expect(errors.every((e) => e instanceof NotEntitledError)).toBe(true);
    expect(errors.map((e) => (e as NotEntitledError).pair).sort()).toEqual(["HBAR/USD", "WHBAR/USD"]);
    base.streams[0]!.push([feed(BTC, "4510000000000", 501)]);
    expect(ticks.map((t) => [t.pair, t.publishTime])).toEqual([
      ["BTC/USD", 500],
      ["BTC/USD", 501],
    ]);
    // Known-denied feeds fail fast without another Hermes round trip.
    const calls = base.latestCalls;
    await expect(source.latest("HBAR/USD")).rejects.toBeInstanceOf(NotEntitledError);
    expect(base.latestCalls).toBe(calls);
    unsub();
  });

  it("latest learns a denied feed from the 403", async () => {
    const hermes: HermesLike = { latest: async () => Promise.reject(notEntitled(HBAR)), openStream: () => Promise.reject(new Error("unused")) };
    await expect(createPythPriceSource({ hermes }).latest("HBAR/USD")).rejects.toBeInstanceOf(NotEntitledError);
  });
});

// Live read-only check of the feed-id map against Hermes: LIVE_READ=1
describe.skipIf(!process.env.LIVE_READ)("Hermes live read", () => {
  it("every mapped feed id exists; entitled feeds return fresh prices, the rest NotEntitledError", async () => {
    const client = new HermesClient("https://hermes.pyth.network");
    const feeds = await client.getPriceFeeds({ assetType: "crypto" });
    const byId = new Map(feeds.map((f) => [f.id, f.attributes.symbol]));
    for (const [pair, id] of Object.entries(PYTH_FEED_IDS)) expect(byId.get(id), pair).toBe(`Crypto.${pair}`);
    // The public Hermes endpoint answers 401 for price reads without PYTH_API_KEY (metadata stays open).
    try {
      process.loadEnvFile();
    } catch {
      // no .env
    }
    const env = loadEnv();
    if (!env.PYTH_API_KEY) return;
    // Grants are per market (403 "Not entitled" for the rest), so each pair is either a fresh price or NotEntitledError.
    const source = createPythPriceSource(pythOptionsFromEnv(env));
    const entitled: string[] = [];
    const denied: string[] = [];
    for (const pair of Object.keys(PYTH_FEED_IDS)) {
      try {
        const tick = await source.latest(pair);
        expect(tick.price, pair).toBeGreaterThan(0);
        expect(Date.now() / 1000 - tick.publishTime, pair).toBeLessThan(300);
        entitled.push(pair);
      } catch (err) {
        if (!(err instanceof NotEntitledError)) throw err;
        denied.push(pair);
      }
    }
    console.info(`Pyth entitled: ${entitled.join(", ") || "none"}; not entitled: ${denied.join(", ") || "none"}`);
  }, 60_000);
});
