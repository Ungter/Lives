import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { KillCondition, KillSnapshot, PriceTick } from "../shared/schemas.js";
import { checkPrice, evaluateKillConditions, markToMarket } from "./kill.js";

const NOW = 1_800_000_000;
const tick = (price: number, over: Partial<PriceTick> = {}): PriceTick => ({
  pair: "HBAR/USD",
  price,
  confidence: price * 0.001,
  publishTime: NOW - 5,
  source: "pyth",
  ...over,
});
const snap = (over: Partial<KillSnapshot> = {}): KillSnapshot => ({ now: NOW, prices: {}, healthFactors: {}, maxPriceAgeSec: 120, ...over });
const one = (c: KillCondition, s: KillSnapshot) => evaluateKillConditions([c], s)[0]!;

describe("priceCross", () => {
  const below: KillCondition = { kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.05 };
  const above: KillCondition = { kind: "priceCross", pair: "HBAR/USD", op: ">", level: 0.05 };

  it("fires strictly across the level and never at it", () => {
    const at = snap({ prices: { "HBAR/USD": tick(0.05) } });
    expect(one(below, at)).toMatchObject({ triggered: false, decidable: true, observed: 0.05 });
    expect(one(above, at)).toMatchObject({ triggered: false, decidable: true });
    const down = snap({ prices: { "HBAR/USD": tick(0.049999) } });
    expect(one(below, down).triggered).toBe(true);
    expect(one(above, down).triggered).toBe(false);
    const up = snap({ prices: { "HBAR/USD": tick(0.050001) } });
    expect(one(above, up).triggered).toBe(true);
    expect(one(below, up).triggered).toBe(false);
  });

  it("property: triggers iff the comparison holds when the price is fresh and confident", () => {
    fc.assert(
      fc.property(fc.double({ min: 1e-6, max: 10, noNaN: true }), fc.double({ min: 1e-6, max: 10, noNaN: true }), (price, level) => {
        const s = snap({ prices: { "HBAR/USD": tick(price) } });
        return one({ ...below, level }, s).triggered === price < level && one({ ...above, level }, s).triggered === price > level;
      }),
    );
  });

  it("never fires on a stale price, whatever the level", () => {
    fc.assert(
      fc.property(fc.double({ min: 1e-6, max: 10, noNaN: true }), fc.integer({ min: 121, max: 1_000_000 }), fc.constantFrom("<" as const, ">" as const), (price, age, op) => {
        const s = snap({ prices: { "HBAR/USD": tick(price, { publishTime: NOW - age }) } });
        const e = one({ kind: "priceCross", pair: "HBAR/USD", op, level: op === "<" ? price * 10 : price / 10 }, s);
        return !e.triggered && !e.decidable && /stale/.test(e.reason);
      }),
    );
  });

  it("age boundary: exactly maxPriceAgeSec is fresh, one second more is stale", () => {
    const fresh = snap({ prices: { "HBAR/USD": tick(0.01, { publishTime: NOW - 120 }) } });
    const stale = snap({ prices: { "HBAR/USD": tick(0.01, { publishTime: NOW - 121 }) } });
    expect(one(below, fresh)).toMatchObject({ triggered: true, decidable: true });
    expect(one(below, stale)).toMatchObject({ triggered: false, decidable: false });
    expect(one(below, snap({ maxPriceAgeSec: 10, prices: { "HBAR/USD": tick(0.01, { publishTime: NOW - 11 }) } })).decidable).toBe(false);
  });

  it("ignores missing, low-confidence, future-dated and invalid prices", () => {
    expect(one(below, snap())).toMatchObject({ triggered: false, decidable: false, reason: expect.stringContaining("no price") });
    expect(one(below, snap({ prices: { "HBAR/USD": tick(0.01, { confidence: 0.001 }) } }))).toMatchObject({ triggered: false, decidable: false, reason: expect.stringContaining("low-confidence") });
    expect(one(below, snap({ prices: { "HBAR/USD": tick(0.01, { publishTime: NOW + 3600 }) } })).decidable).toBe(false);
    expect(one(below, snap({ prices: { "HBAR/USD": tick(Number.NaN) } })).decidable).toBe(false);
    // looser ratio makes the same tick usable
    const loose = evaluateKillConditions([below], snap({ prices: { "HBAR/USD": tick(0.01, { confidence: 0.001 }) } }), { maxConfidenceRatio: 0.5 })[0]!;
    expect(loose).toMatchObject({ triggered: true, decidable: true });
    expect(checkPrice(tick(0.01), snap()).ok).toBe(true);
  });

  it("uses the pair named in the condition", () => {
    const s = snap({ prices: { "HBAR/USD": tick(0.01) } });
    expect(one({ kind: "priceCross", pair: "BTC/USD", op: "<", level: 1e9 }, s).decidable).toBe(false);
  });
});

describe("timeAfter", () => {
  const c: KillCondition = { kind: "timeAfter", unix: NOW };
  it("fires at and after the instant, not before; needs no price data", () => {
    expect(one(c, snap({ now: NOW - 1 }))).toMatchObject({ triggered: false, decidable: true });
    expect(one(c, snap({ now: NOW }))).toMatchObject({ triggered: true, decidable: true });
    expect(one(c, snap({ now: NOW + 1 })).triggered).toBe(true);
  });
  it("is decidable even when every price is stale", () => {
    const s = snap({ now: NOW + 5, prices: { "HBAR/USD": tick(0.01, { publishTime: 1 }) } });
    expect(one(c, s)).toMatchObject({ triggered: true, decidable: true });
  });
});

describe("drawdownBelow", () => {
  const c: KillCondition = { kind: "drawdownBelow", bps: 2000 };
  it("fires at exactly the threshold", () => {
    expect(one(c, snap({ drawdownBps: 1999 }))).toMatchObject({ triggered: false, decidable: true });
    expect(one(c, snap({ drawdownBps: 2000 }))).toMatchObject({ triggered: true, decidable: true, observed: 2000 });
    expect(one(c, snap({ drawdownBps: 2001 })).triggered).toBe(true);
    expect(one(c, snap({ drawdownBps: 0 })).triggered).toBe(false);
  });
  it("is undecidable without a mark", () => {
    expect(one(c, snap())).toMatchObject({ triggered: false, decidable: false });
    expect(one(c, snap({ drawdownBps: Number.NaN })).decidable).toBe(false);
  });
});

describe("healthFactorBelow", () => {
  const c: KillCondition = { kind: "healthFactorBelow", market: "HBAR", level: 1.2 };
  it("fires strictly below the level", () => {
    expect(one(c, snap({ healthFactors: { HBAR: 1.2 } }))).toMatchObject({ triggered: false, decidable: true });
    expect(one(c, snap({ healthFactors: { HBAR: 1.1999 } }))).toMatchObject({ triggered: true, decidable: true });
    expect(one(c, snap({ healthFactors: { HBAR: 3 } })).triggered).toBe(false);
  });
  it("is undecidable for a missing or other market", () => {
    expect(one(c, snap())).toMatchObject({ triggered: false, decidable: false });
    expect(one(c, snap({ healthFactors: { USDC: 0.1 } })).decidable).toBe(false);
  });
});

describe("evidence", () => {
  const c: KillCondition = { kind: "evidence", convictionBelow: 0.3 };
  it("fires strictly below the conviction level", () => {
    expect(one(c, snap({ conviction: 0.3 }))).toMatchObject({ triggered: false, decidable: true });
    expect(one(c, snap({ conviction: 0.2999 }))).toMatchObject({ triggered: true, decidable: true });
    expect(one(c, snap({ conviction: 0 })).triggered).toBe(true);
    expect(one(c, snap({ conviction: 1 })).triggered).toBe(false);
  });
  it("is undecidable without a reading", () => {
    expect(one(c, snap())).toMatchObject({ triggered: false, decidable: false });
  });
});

describe("evaluateKillConditions", () => {
  it("returns one evaluation per condition, in order, with the condition attached", () => {
    const conditions: KillCondition[] = [
      { kind: "timeAfter", unix: NOW + 100 },
      { kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.05 },
      { kind: "evidence", convictionBelow: 0.2 },
    ];
    const out = evaluateKillConditions(conditions, snap({ prices: { "HBAR/USD": tick(0.04) } }));
    expect(out.map((e) => [e.condition.kind, e.triggered, e.decidable])).toEqual([
      ["timeAfter", false, true],
      ["priceCross", true, true],
      ["evidence", false, false],
    ]);
    expect(out.every((e, i) => e.condition === conditions[i])).toBe(true);
    expect(evaluateKillConditions([], snap())).toEqual([]);
  });

  it("property: an undecidable evaluation is never triggered", () => {
    const cond = fc.oneof(
      fc.record({ kind: fc.constant("priceCross" as const), pair: fc.constantFrom("HBAR/USD", "BTC/USD"), op: fc.constantFrom("<" as const, ">" as const), level: fc.double({ min: 1e-6, max: 10, noNaN: true }) }),
      fc.record({ kind: fc.constant("drawdownBelow" as const), bps: fc.integer({ min: 1, max: 10_000 }) }),
      fc.record({ kind: fc.constant("healthFactorBelow" as const), market: fc.constantFrom("HBAR", "USDC"), level: fc.double({ min: 0.1, max: 3, noNaN: true }) }),
      fc.record({ kind: fc.constant("evidence" as const), convictionBelow: fc.double({ min: 0, max: 1, noNaN: true }) }),
    );
    fc.assert(
      fc.property(fc.array(cond, { maxLength: 6 }), fc.integer({ min: 0, max: 100_000 }), (conditions, age) => {
        const s = snap({ prices: { "HBAR/USD": tick(0.04, { publishTime: NOW - age }) } });
        return evaluateKillConditions(conditions, s).every((e) => e.decidable || !e.triggered);
      }),
    );
  });
});

describe("markToMarket", () => {
  const prices = (hbar: number, over: Partial<PriceTick> = {}) => ({ "HBAR/USD": tick(hbar, over) });
  const legs = [
    { asset: "HBAR", entryUsd: 60 },
    { asset: "USDC", entryUsd: 40 },
  ];
  it("marks volatile legs by price ratio and stables at par", () => {
    const r = markToMarket(legs, { HBAR: 0.1 }, prices(0.05), snap());
    expect(r).toMatchObject({ decidable: true, entryUsd: 100, valueUsd: 70 });
    expect(r.drawdownBps).toBeCloseTo(3000, 6);
    expect(markToMarket(legs, { HBAR: 0.1 }, prices(0.2), snap()).drawdownBps).toBe(0); // profit is not a drawdown
  });
  it("hits the exact threshold boundary", () => {
    const r = markToMarket([{ asset: "HBAR", entryUsd: 100 }], { HBAR: 0.1 }, prices(0.08), snap());
    expect(r.drawdownBps).toBeCloseTo(2000, 6);
    expect(one({ kind: "drawdownBelow", bps: 2000 }, snap({ drawdownBps: r.drawdownBps })).triggered).toBe(true);
  });
  it("is undecidable on stale or missing prices and missing entry marks", () => {
    expect(markToMarket(legs, { HBAR: 0.1 }, prices(0.05, { publishTime: NOW - 500 }), snap()).decidable).toBe(false);
    expect(markToMarket(legs, { HBAR: 0.1 }, {}, snap()).decidable).toBe(false);
    expect(markToMarket(legs, {}, prices(0.05), snap()).decidable).toBe(false);
    expect(markToMarket([], {}, {}, snap()).decidable).toBe(false);
    expect(markToMarket([{ asset: "SAUCE", entryUsd: 10 }], { SAUCE: 1 }, prices(0.05), snap()).decidable).toBe(false);
  });
  it("prices WHBAR through its own pair key", () => {
    const p = { "WHBAR/USD": tick(0.05, { pair: "WHBAR/USD" }) };
    expect(markToMarket([{ asset: "WHBAR", entryUsd: 10 }], { WHBAR: 0.1 }, p, snap()).valueUsd).toBe(5);
  });
});
