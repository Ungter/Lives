import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BPS,
  WAD,
  applySlippage,
  collateralSeized,
  decimalToWadCeil,
  grossUpForSlippage,
  healthFactorWad,
  leverageBps,
  liquidationProfit,
  liquidationProfitEstimate,
  maxLiquidatable,
  parseReserveConfig,
  premiumCeil,
  premiumFloor,
  projectHealthFactor,
  repayAmount,
  swapMinOut,
  wadToDecimal,
  MAX_UINT256,
} from "./math.js";

const amountArb = fc.bigInt({ min: 0n, max: 2n ** 80n });
const bpsArb = fc.bigInt({ min: 0n, max: 10_000n });
const slipArb = fc.integer({ min: 0, max: 10_000 });

describe("flash premium and repayment", () => {
  it("repays at least amount + the pool's (floored) premium and the rounded-up premium", () => {
    fc.assert(
      fc.property(amountArb, bpsArb, (amount, bps) => {
        const repay = repayAmount(amount, bps);
        expect(repay).toBeGreaterThanOrEqual(amount + premiumFloor(amount, bps));
        expect(repay).toBe(amount + premiumCeil(amount, bps));
        expect(premiumCeil(amount, bps) - premiumFloor(amount, bps)).toBeLessThanOrEqual(1n);
      }),
    );
  });

  it("matches the 9 bps testnet premium", () => {
    expect(premiumFloor(1_000_000n, 9n)).toBe(900n);
    expect(repayAmount(1_000_000n, 9n)).toBe(1_000_900n);
    expect(repayAmount(1n, 9n)).toBe(2n); // 0.0009 rounds up to 1
    expect(repayAmount(0n, 9n)).toBe(0n);
  });
});

describe("minOut", () => {
  it("minOut never exceeds the quote and never drops below the slippage bound", () => {
    fc.assert(
      fc.property(amountArb, slipArb, (quote, slip) => {
        const out = applySlippage(quote, slip);
        expect(out).toBeLessThanOrEqual(quote);
        expect(out * BPS).toBeGreaterThanOrEqual(quote * (BPS - BigInt(slip)) - BPS);
        expect(swapMinOut(quote, slip)).toBeLessThanOrEqual(quote);
      }),
    );
  });

  it("swapMinOut honours the floor but is capped by the quote", () => {
    expect(swapMinOut(1_000n, 100, 995n)).toBe(995n);
    expect(swapMinOut(1_000n, 100, 5_000n)).toBe(1_000n);
    expect(swapMinOut(1_000n, 100)).toBe(990n);
    expect(swapMinOut(0n, 100)).toBe(0n);
  });

  it("grossing up for slippage guarantees the slippage-adjusted output still covers the need", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 2n ** 80n }), fc.integer({ min: 0, max: 9_999 }), (need, slip) => {
        expect(applySlippage(grossUpForSlippage(need, slip), slip)).toBeGreaterThanOrEqual(need);
      }),
    );
  });

  it("rejects out-of-range slippage", () => {
    expect(() => applySlippage(1n, -1)).toThrow();
    expect(() => applySlippage(1n, 10_001)).toThrow();
    expect(() => grossUpForSlippage(1n, 10_000)).toThrow();
  });
});

describe("reserve configuration", () => {
  it("decodes the Aave v2 bit layout", () => {
    const config = 7_500n | (8_000n << 16n) | (10_500n << 32n) | (8n << 48n) | (1n << 56n) | (1n << 58n);
    expect(parseReserveConfig(config)).toEqual({
      ltvBps: 7_500,
      liquidationThresholdBps: 8_000,
      liquidationBonusBps: 10_500,
      decimals: 8,
      active: true,
      frozen: false,
      borrowingEnabled: true,
    });
  });

  it("decodes the live testnet reserve word (XSAUCE)", () => {
    const parsed = parseReserveConfig(36893850170625298013016n);
    expect(parsed.active).toBe(true);
    expect(parsed.decimals).toBeGreaterThan(0);
    expect(parsed.liquidationBonusBps).toBeGreaterThan(10_000);
  });
});

describe("health factor", () => {
  it("is collateral * threshold / debt", () => {
    expect(healthFactorWad(200n, 100n, 8_000n)).toBe((16n * WAD) / 10n);
    expect(healthFactorWad(100n, 0n, 8_000n)).toBeUndefined();
  });

  it("maps the pool's no-debt sentinel to null", () => {
    expect(wadToDecimal(MAX_UINT256)).toBeNull();
    expect(wadToDecimal((125n * WAD) / 100n)).toBeCloseTo(1.25, 9);
  });

  it("rounds the target up to a WAD so the on-chain minimum is never below the request", () => {
    expect(decimalToWadCeil(1.1)).toBeGreaterThanOrEqual(11n * 10n ** 17n);
    fc.assert(
      fc.property(fc.double({ min: 1, max: 5, noNaN: true }), (hf) => {
        expect(Number(decimalToWadCeil(hf)) / 1e18).toBeGreaterThanOrEqual(hf - 1e-12);
      }),
    );
    expect(() => decimalToWadCeil(0)).toThrow();
  });

  it("projects a leverage loop: more collateral and more debt lowers the health factor", () => {
    const state = { collateralBase: 100n * 10n ** 8n, debtBase: 0n, liquidationThresholdBps: 8_000n };
    const hf = projectHealthFactor(state, [{ valueBase: 100n * 10n ** 8n, thresholdBps: 8_000 }], 100n * 10n ** 8n);
    expect(hf).toBe((16n * WAD) / 10n);
    expect(projectHealthFactor(state, [], -1n)).toBeUndefined();
  });

  it("leverage is collateral / equity rounded up", () => {
    expect(leverageBps(200n, 100n)).toBe(20_000n);
    expect(leverageBps(300n, 100n)).toBe(15_000n);
    expect(leverageBps(100n, 100n)).toBeUndefined();
    fc.assert(
      fc.property(fc.bigInt({ min: 2n, max: 2n ** 60n }), fc.bigInt({ min: 0n, max: 2n ** 60n }), (collateral, debt) => {
        const lev = leverageBps(collateral, debt);
        if (debt >= collateral) expect(lev).toBeUndefined();
        else expect(lev! * (collateral - debt)).toBeGreaterThanOrEqual(collateral * BPS);
      }),
    );
  });
});

describe("liquidation economics", () => {
  it("close factor is 50%", () => {
    expect(maxLiquidatable(1_000n)).toBe(500n);
    expect(maxLiquidatable(1n)).toBe(0n);
  });

  it("sizes the seized collateral with the bonus and the asset decimals", () => {
    // 500 USDC (6 dp) at $1 against WHBAR (8 dp) at $0.05 with a 5% bonus -> 10,500 WHBAR.
    expect(
      collateralSeized({
        debtToCover: 500_000_000n,
        debtPrice: 100_000_000n,
        collateralPrice: 5_000_000n,
        debtDecimals: 6,
        collateralDecimals: 8,
        liquidationBonusBps: 10_500,
      }),
    ).toBe(1_050_000_000_000n);
  });

  it("profit = bonus - premium - impact", () => {
    const e = liquidationProfitEstimate({ debtToCover: 1_000_000n, liquidationBonusBps: 10_500, premiumBps: 9n, impactBps: 100 });
    expect(e.seizedValue).toBe(1_050_000n);
    expect(e.swapOut).toBe(1_039_500n);
    expect(e.premium).toBe(900n);
    expect(e.profit).toBe(1_039_500n - 1_000_000n - 900n);
  });

  it("is monotone: a higher premium or impact never raises the profit", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 2n ** 70n }), fc.integer({ min: 10_000, max: 12_000 }), bpsArb, bpsArb, slipArb, slipArb, (debt, bonus, p1, p2, i1, i2) => {
        const lowP = p1 < p2 ? p1 : p2;
        const highP = p1 < p2 ? p2 : p1;
        const lowI = Math.min(i1, i2);
        const highI = Math.max(i1, i2);
        const base = liquidationProfitEstimate({ debtToCover: debt, liquidationBonusBps: bonus, premiumBps: lowP, impactBps: lowI }).profit;
        expect(liquidationProfitEstimate({ debtToCover: debt, liquidationBonusBps: bonus, premiumBps: highP, impactBps: lowI }).profit).toBeLessThanOrEqual(base);
        expect(liquidationProfitEstimate({ debtToCover: debt, liquidationBonusBps: bonus, premiumBps: lowP, impactBps: highI }).profit).toBeLessThanOrEqual(base);
      }),
    );
  });

  it("realised profit is the swap output minus loan and rounded-up premium", () => {
    expect(liquidationProfit(1_039_500n, 1_000_000n, 9n)).toBe(38_600n);
  });
});
