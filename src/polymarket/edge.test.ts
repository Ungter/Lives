import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_KELLY_K, evaluateEdge, feePerShare, sizeOrder, type SizeInput } from "./edge.js";

const base: SizeInput = { p: 0.7, price: 0.55, feeRate: 0.02, minEdge: 0.05, k: 0.25, bankrollUsd: 25, floatUsd: 25, takeRemainingUsd: 10, dayRemainingUsd: 20, ceilingRemainingUsd: 25, minShares: 5 };

describe("edge", () => {
  it("buying YES at the ask needs p - m - fee >= minEdge; NO is the mirror", () => {
    const r = evaluateEdge({ p: 0.7, yesAsk: 0.55, noAsk: 0.47, minEdge: 0.05, feeRate: 0.02 });
    expect(r.yes!.edge).toBeCloseTo(0.7 - 0.55 - feePerShare(0.55, 0.02), 10);
    expect(r.best?.outcome).toBe("yes");
    const no = evaluateEdge({ p: 0.3, yesAsk: 0.47, noAsk: 0.55, minEdge: 0.05, feeRate: 0.02 });
    expect(no.best?.outcome).toBe("no");
    expect(no.no!.p).toBeCloseTo(0.7, 10);
    expect(no.no!.edge).toBeCloseTo(0.7 - 0.55 - feePerShare(0.55, 0.02), 10);
  });

  it("no trade when the edge after fees is below the minimum, or an ask is missing", () => {
    expect(evaluateEdge({ p: 0.58, yesAsk: 0.55, noAsk: 0.47, minEdge: 0.05, feeRate: 0.02 }).best).toBeUndefined();
    expect(evaluateEdge({ p: 0.9, yesAsk: undefined, noAsk: undefined, minEdge: 0.05, feeRate: 0 }).best).toBeUndefined();
    expect(evaluateEdge({ p: 0.9, yesAsk: 1, noAsk: 0, minEdge: 0.05, feeRate: 0 }).best).toBeUndefined();
  });

  it("the spread is inside the edge: a wider ask loses edge one for one", () => {
    const tight = evaluateEdge({ p: 0.7, yesAsk: 0.55, noAsk: undefined, minEdge: 0, feeRate: 0 }).yes!.edge;
    const wide = evaluateEdge({ p: 0.7, yesAsk: 0.6, noAsk: undefined, minEdge: 0, feeRate: 0 }).yes!.edge;
    expect(tight - wide).toBeCloseTo(0.05, 10);
  });
});

describe("sizeOrder", () => {
  it("is fractional Kelly f = k (p - m') / (1 - m') of the bankroll", () => {
    const r = sizeOrder({ ...base, bankrollUsd: 100, floatUsd: 100, takeRemainingUsd: 100, dayRemainingUsd: 100, ceilingRemainingUsd: 100 });
    const eff = 0.55 + feePerShare(0.55, 0.02);
    expect(r.fraction).toBeCloseTo((0.25 * (0.7 - eff)) / (1 - eff), 10);
    expect(r.usd).toBeCloseTo(r.fraction * 100, 1);
  });

  it("k above a quarter is clamped to a quarter", () => {
    const a = sizeOrder({ ...base, k: 1 });
    const b = sizeOrder({ ...base, k: MAX_KELLY_K });
    expect(a).toEqual(b);
  });

  it("zero below the minimum edge, with no budget, and below the market minimum", () => {
    expect(sizeOrder({ ...base, p: 0.57 }).reason).toBe("edge_below_minimum");
    expect(sizeOrder({ ...base, takeRemainingUsd: 0 }).reason).toBe("no_budget");
    expect(sizeOrder({ ...base, takeRemainingUsd: 1, minShares: 5 }).reason).toBe("below_minimum_size");
  });

  const inputs = fc.record({
    p: fc.double({ min: 0, max: 1, noNaN: true }),
    price: fc.double({ min: 0.01, max: 0.99, noNaN: true }),
    feeRate: fc.double({ min: 0, max: 0.1, noNaN: true }),
    minEdge: fc.double({ min: 0, max: 0.3, noNaN: true }),
    k: fc.double({ min: 0, max: 2, noNaN: true }),
    bankrollUsd: fc.double({ min: 0, max: 1_000, noNaN: true }),
    floatUsd: fc.double({ min: 0, max: 1_000, noNaN: true }),
    takeRemainingUsd: fc.double({ min: -10, max: 1_000, noNaN: true }),
    dayRemainingUsd: fc.double({ min: -10, max: 1_000, noNaN: true }),
    ceilingRemainingUsd: fc.double({ min: -10, max: 1_000, noNaN: true }),
    minShares: fc.double({ min: 0, max: 10, noNaN: true }),
  });

  it("property: the size never exceeds the budgets, the settled float or the ceiling", () => {
    fc.assert(
      fc.property(inputs, (i) => {
        const r = sizeOrder(i);
        const cap = Math.max(0, Math.min(i.floatUsd, i.takeRemainingUsd, i.dayRemainingUsd, i.ceilingRemainingUsd ?? Infinity));
        expect(r.usd).toBeLessThanOrEqual(cap + 1e-9);
        expect(r.usd).toBeLessThanOrEqual(Math.max(0, i.bankrollUsd) * Math.min(Math.max(i.k, 0), MAX_KELLY_K) + 1e-9);
        // shares are paid for at price plus fee, so the cost the policy sees never exceeds usd
        expect(r.shares * (i.price + feePerShare(i.price, i.feeRate))).toBeLessThanOrEqual(r.usd + 1e-9);
      }),
      { numRuns: 400 },
    );
  });

  it("property: no trade below the minimum edge (after fees), and none with an edge of zero or less", () => {
    fc.assert(
      fc.property(inputs, (i) => {
        const r = sizeOrder(i);
        const edge = i.p - i.price - feePerShare(i.price, i.feeRate);
        if (edge < i.minEdge || edge <= 0) expect(r.shares).toBe(0);
        if (r.shares > 0) expect(edge).toBeGreaterThanOrEqual(i.minEdge - 1e-12);
      }),
      { numRuns: 400 },
    );
  });

  it("property: size is monotone in the edge (a higher forecast never buys fewer shares)", () => {
    fc.assert(
      fc.property(inputs, fc.double({ min: 0, max: 1, noNaN: true }), (i, bump) => {
        const lo = sizeOrder(i);
        const hi = sizeOrder({ ...i, p: Math.min(1, i.p + bump) });
        expect(hi.shares).toBeGreaterThanOrEqual(lo.shares - 1e-9);
      }),
      { numRuns: 400 },
    );
  });

  it("property: more budget or float never buys fewer shares", () => {
    fc.assert(
      fc.property(inputs, fc.double({ min: 0, max: 50, noNaN: true }), (i, extra) => {
        const lo = sizeOrder(i);
        const hi = sizeOrder({ ...i, floatUsd: i.floatUsd + extra, takeRemainingUsd: i.takeRemainingUsd + extra, dayRemainingUsd: i.dayRemainingUsd + extra, ceilingRemainingUsd: (i.ceilingRemainingUsd ?? 0) + extra, bankrollUsd: i.bankrollUsd + extra });
        expect(hi.shares).toBeGreaterThanOrEqual(lo.shares - 1e-9);
      }),
      { numRuns: 300 },
    );
  });
});
