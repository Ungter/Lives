import { describe, expect, it } from "vitest";
import { estimateCheckCost, gasPriceTinybar, horizonSecFor, MIN_RESERVE_HBAR } from "./cost.js";
import { checkIntervalResolver, horizonDaysResolver } from "./interval.js";

/** 181 tinybar per gas as eth_gasPrice reports it (weibar). */
const GAS_181 = 181n * 10_000_000_000n;

describe("estimateCheckCost", () => {
  it("reproduces the testnet measurement: 4M gas x 181 tinybar = 7.24 HBAR up front, 2.6 HBAR per check", () => {
    const c = estimateCheckCost({ gasPriceWeibar: GAS_181, intervalSec: 3600, horizonSec: 3 * 3600 });
    expect(c).toMatchObject({ upfrontHbar: 7.24, hbarPerCheck: 2.6, checks: 3, checksToFund: 3, reserveHbar: 15.04, capped: false });
    expect(c.reserveTinybar).toBe(1_504_000_000n);
    expect(c.perDay).toBe(62.4);
  });

  it("caps the reserve at maxReserveHbar by funding fewer checks", () => {
    const c = estimateCheckCost({ gasPriceWeibar: GAS_181, intervalSec: 900, horizonSec: 7 * 86_400, maxReserveHbar: 25 });
    expect(c.checks).toBe(672);
    expect(c.checksToFund).toBe(6);
    expect(c.reserveHbar).toBe(22.84);
    expect(c.capped).toBe(true);
  });

  it("never plans below the module's MIN_RESERVE (it would refuse to book)", () => {
    const c = estimateCheckCost({ gasPriceWeibar: 0n, intervalSec: 86_400, horizonSec: 0 });
    expect(c.checks).toBe(1);
    expect(c.reserveHbar).toBe(MIN_RESERVE_HBAR);
  });

  it("per day scales with the interval", () => {
    const at = (intervalSec: number) => estimateCheckCost({ gasPriceWeibar: GAS_181, intervalSec, horizonSec: 86_400 }).perDay;
    expect(at(300)).toBe(748.8);
    expect(at(86_400)).toBe(2.6);
    expect(at(604_800)).toBeCloseTo(2.6 / 7, 6);
  });

  it("rejects an interval outside the module's bounds and a negative horizon", () => {
    expect(() => estimateCheckCost({ gasPriceWeibar: GAS_181, intervalSec: 299, horizonSec: 1 })).toThrow(RangeError);
    expect(() => estimateCheckCost({ gasPriceWeibar: GAS_181, intervalSec: 2_592_001, horizonSec: 1 })).toThrow(RangeError);
    expect(() => estimateCheckCost({ gasPriceWeibar: GAS_181, intervalSec: 3600, horizonSec: -1 })).toThrow(RangeError);
  });

  it("rounds a gas price up to whole tinybars", () => {
    expect(gasPriceTinybar(GAS_181)).toBe(181n);
    expect(gasPriceTinybar(GAS_181 + 1n)).toBe(182n);
    expect(gasPriceTinybar("0")).toBe(0n);
  });
});

describe("horizonSecFor", () => {
  it("a future timeAfter deadline wins, then the thesis horizon, then the fallback", () => {
    expect(horizonSecFor({ nowSec: 1_000, deadlineUnix: 4_600, horizonDays: 30 })).toBe(3_600);
    expect(horizonSecFor({ nowSec: 5_000, deadlineUnix: 4_600, horizonDays: 2 })).toBe(172_800);
    expect(horizonSecFor({ nowSec: 0 })).toBe(30 * 86_400);
    expect(horizonSecFor({ nowSec: 0, fallbackSec: 10 })).toBe(10);
  });
});

describe("checkIntervalResolver", () => {
  const take = (checkIntervalSec?: number) => ({ userId: "u1", intake: checkIntervalSec ? { checkIntervalSec } : {}, thesis: { horizonDays: 14 } });

  it("uses the take's intake choice, else the owner's profile, else 3600", async () => {
    const profile = async () => ({ checkIntervalSec: 21_600 });
    expect(await checkIntervalResolver({ loadTake: async () => take(900), profileFor: profile })("t")).toBe(900);
    expect(await checkIntervalResolver({ loadTake: async () => take(), profileFor: profile })("t")).toBe(21_600);
    expect(await checkIntervalResolver({ loadTake: async () => take(), profileFor: async () => Promise.reject(new Error("db")) })("t")).toBe(3600);
    expect(await checkIntervalResolver({ loadTake: async () => undefined, profileFor: profile })("t")).toBe(3600);
  });

  it("reads the thesis horizon for the reserve", async () => {
    expect(await horizonDaysResolver(async () => take())("t")).toBe(14);
    expect(await horizonDaysResolver(async () => undefined)("t")).toBeUndefined();
  });
});
