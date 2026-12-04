import { describe, expect, it } from "vitest";
import { HermesClient } from "@pythnetwork/hermes-client";
import { PYTH_FEED_IDS, feedIdFor, pairsForFeed } from "./feeds.js";
import { loadEnv } from "../config/env.js";
import { createPythPriceSource, pythOptionsFromEnv, feedToTick, scalePythValue, type HermesLike, type ParsedFeed } from "./pyth.js";
import type { PriceTick } from "../shared/schemas.js";

const HBAR = PYTH_FEED_IDS["HBAR/USD"]!;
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
    unsub();
  });
});

// Live read-only check of the feed-id map against Hermes: LIVE_READ=1
describe.skipIf(!process.env.LIVE_READ)("Hermes live read", () => {
  it("every mapped feed id exists and HBAR/USD returns a fresh positive price", async () => {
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
    // A key without a crypto entitlement gets 403 "Not entitled": the feed map was verified above, the price read is skipped.
    try {
      const tick = await createPythPriceSource(pythOptionsFromEnv(loadEnv())).latest("HBAR/USD");
      expect(tick.price).toBeGreaterThan(0);
      expect(Date.now() / 1000 - tick.publishTime).toBeLessThan(300);
    } catch (err) {
      if (!/status: 40[13]/.test(String(err))) throw err;
      console.warn(`Hermes price read not entitled for this key: ${String(err).slice(0, 120)}`);
    }
  });
});
