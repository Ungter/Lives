import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { defaultProfile } from "../../shared/schemas.js";
import { decideAction, scoreConviction, SOURCE_WEIGHTS } from "./conviction.js";
import { DEFAULT_TRIM_GUARD, evaluateTrimGuard, remainingFraction, shouldRearm, type TrimGuardConfig, type TrimRecord } from "./guards.js";

const profile = defaultProfile(); // tauTrim 0.4, tauExit 0.2, trimPct 25, autonomyThresholdUsd 100
const EPS = 1e-9;

describe("conviction stays in [0, 1]", () => {
  const input = fc.record({
    findingId: fc.string({ minLength: 1, maxLength: 3 }),
    polarity: fc.constantFrom(-1 as const, 1 as const),
    strength: fc.double({ min: -2, max: 3, noNaN: true }),
    sourceType: fc.constantFrom(...(Object.keys(SOURCE_WEIGHTS) as (keyof typeof SOURCE_WEIGHTS)[])),
  });
  it("over any sequence of finding batches and step sizes", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1, noNaN: true }), fc.array(fc.array(input, { maxLength: 6 }), { maxLength: 20 }), fc.double({ min: 0, max: 10, noNaN: true }), (start, batches, k) => {
        let c = start;
        for (const batch of batches) {
          c = scoreConviction(c, batch, k);
          if (!(c >= 0 && c <= 1)) return false;
          const d = decideAction(c, profile, { positionUsd: 50, autonomyLevel: "threshold" });
          if (c < profile.tauExit ? d.action !== "exit" : c < profile.tauTrim ? d.action !== "trim" : d.action !== "hold") return false;
        }
        return true;
      }),
    );
  });
});

describe("decideAction thresholds (strict boundaries)", () => {
  it.each([
    [0, "exit"],
    [profile.tauExit - EPS, "exit"],
    [profile.tauExit, "trim"],
    [profile.tauExit + EPS, "trim"],
    [profile.tauTrim - EPS, "trim"],
    [profile.tauTrim, "hold"],
    [profile.tauTrim + EPS, "hold"],
    [1, "hold"],
  ])("conviction %s -> %s", (c, action) => {
    expect(decideAction(c, profile, { autonomyLevel: "auto" }).action).toBe(action);
  });

  it("clamps out-of-range conviction and rejects non-finite", () => {
    expect(decideAction(-3, profile).action).toBe("exit");
    expect(decideAction(7, profile).action).toBe("hold");
    expect(() => decideAction(Number.NaN, profile)).toThrow(RangeError);
  });

  it("autonomy: ask always parks, auto never, threshold compares the USD moved with autonomyThresholdUsd (strictly greater)", () => {
    const trimC = 0.3;
    const exitC = 0.1;
    expect(decideAction(trimC, profile, { autonomyLevel: "ask" }).requiresApproval).toBe(true);
    expect(decideAction(exitC, profile, { autonomyLevel: "ask" }).requiresApproval).toBe(true);
    expect(decideAction(exitC, profile, { autonomyLevel: "auto" }).requiresApproval).toBe(false);
    // trim moves 25% of the position: $400 * 25% = $100, not above the $100 threshold; $400.04 is
    expect(decideAction(trimC, profile, { autonomyLevel: "threshold", positionUsd: 400 }).requiresApproval).toBe(false);
    expect(decideAction(trimC, profile, { autonomyLevel: "threshold", positionUsd: 400.04 }).requiresApproval).toBe(true);
    // an exit moves everything
    expect(decideAction(exitC, profile, { autonomyLevel: "threshold", positionUsd: 100 }).requiresApproval).toBe(false);
    expect(decideAction(exitC, profile, { autonomyLevel: "threshold", positionUsd: 100.01 }).requiresApproval).toBe(true);
    // unknown position value fails closed; hold never needs approval
    expect(decideAction(trimC, profile, { autonomyLevel: "threshold" }).requiresApproval).toBe(true);
    expect(decideAction(0.9, profile, { autonomyLevel: "ask" }).requiresApproval).toBe(false);
  });
});

describe("evaluateTrimGuard", () => {
  const MIN = 60_000;
  const cfg: TrimGuardConfig = { cooldownMs: 60 * MIN, rearmBand: 0.05, minRemainingFraction: 0.25, minTrimPct: 1 };
  const T0 = 1_800_000_000_000;
  const trim = (over: Partial<TrimRecord> = {}): TrimRecord => ({ atMs: T0, pct: 25, rearmed: false, ...over });
  const ask = (history: TrimRecord[], nowMs: number, conviction = 0.3, requestedPct = 25) =>
    evaluateTrimGuard({ conviction, tauTrim: 0.4, requestedPct, history, nowMs }, cfg);

  it("first trim is allowed in full", () => {
    expect(ask([], T0)).toEqual({ allowed: true, pct: 25, remainingAfter: 0.75 });
  });

  it("one trim per band crossing: noise below tauTrim does not trim again, even after the cooldown", () => {
    const r = ask([trim()], T0 + 24 * 60 * MIN);
    expect(r).toMatchObject({ allowed: false, reason: "same_band" });
  });

  it("re-arms exactly at tauTrim + band", () => {
    expect(shouldRearm(0.45 - EPS, 0.4, 0.05)).toBe(false);
    expect(shouldRearm(0.45, 0.4, 0.05)).toBe(true);
    // a trim marked re-armed (conviction recovered, then fell again) may trim again once the cooldown passed
    expect(ask([trim({ rearmed: true })], T0 + 60 * MIN)).toMatchObject({ allowed: true });
  });

  it("cooldown boundary: blocked one ms before, allowed exactly at the cooldown", () => {
    const history = [trim({ rearmed: true })];
    expect(ask(history, T0 + cfg.cooldownMs - 1)).toMatchObject({ allowed: false, reason: "cooldown" });
    expect(ask(history, T0 + cfg.cooldownMs)).toMatchObject({ allowed: true });
  });

  it("cooldown uses the newest trim", () => {
    const history = [trim({ atMs: T0, rearmed: true }), trim({ atMs: T0 + 100 * MIN, rearmed: true })];
    expect(ask(history, T0 + 120 * MIN)).toMatchObject({ allowed: false, reason: "cooldown" });
  });

  it("floor: trims shrink to keep the minimum position and never below; then only an exit closes it", () => {
    let history: TrimRecord[] = [];
    let now = T0;
    for (let i = 0; i < 20; i++) {
      const r = ask(history, now, 0.3, 40);
      if (!r.allowed) {
        expect(r.reason).toBe("floor");
        break;
      }
      history = [...history, { atMs: now, pct: r.pct, rearmed: true }];
      expect(remainingFraction(history)).toBeGreaterThanOrEqual(cfg.minRemainingFraction - 1e-12);
      now += cfg.cooldownMs;
    }
    expect(remainingFraction(history)).toBeGreaterThanOrEqual(0.25 - 1e-12);
    expect(remainingFraction(history)).toBeLessThan(0.3); // got close to the floor
    expect(ask(history, now, 0.3, 40)).toMatchObject({ allowed: false, reason: "floor" });
  });

  it("the final trim is cut to what the floor allows", () => {
    // 0.5 left, floor 0.25 -> at most 50% of what remains
    const r = ask([{ atMs: T0, pct: 50, rearmed: true }], T0 + cfg.cooldownMs, 0.3, 90);
    expect(r).toMatchObject({ allowed: true, pct: 50 });
  });

  it("property: any sequence of allowed trims keeps remaining >= floor", () => {
    fc.assert(
      fc.property(fc.array(fc.double({ min: 0.1, max: 100, noNaN: true }), { minLength: 1, maxLength: 30 }), fc.double({ min: 0, max: 0.9, noNaN: true }), (requests, floor) => {
        const config = { ...cfg, minRemainingFraction: floor, cooldownMs: 0 };
        let history: TrimRecord[] = [];
        requests.forEach((requestedPct, i) => {
          const r = evaluateTrimGuard({ conviction: 0.1, tauTrim: 0.4, requestedPct, history, nowMs: T0 + i }, config);
          if (r.allowed) {
            history = [...history, { atMs: T0 + i, pct: r.pct, rearmed: true }];
            if (r.pct > requestedPct + 1e-9) throw new Error("trim larger than requested");
          }
        });
        return remainingFraction(history) >= floor - 1e-9;
      }),
    );
  });

  it("defaults are sane", () => {
    expect(DEFAULT_TRIM_GUARD.cooldownMs).toBeGreaterThan(0);
    expect(DEFAULT_TRIM_GUARD.minRemainingFraction).toBeGreaterThan(0);
  });
});
