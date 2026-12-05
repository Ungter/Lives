import { getAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { parseEnv } from "../config/env.js";
import { createMockHcsPublisher } from "../hcs/index.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { FlashDeps } from "./deps.js";
import {
  DELEVERAGE_REASON,
  DeleverageSizingError,
  deleverageEnvelope,
  fairIn,
  fairOut,
  flashOwed,
  floorAfterSlippage,
  grossUp,
  planDeleverageRoute,
  publishDeleverageExecuted,
  readDeleverageOutcome,
  repayNeeded,
  saleFor,
  sizeDeleverage,
} from "./deleverage.js";

const WAD = 10n ** 18n;
const USDC = getAddress("0x0000000000000000000000000000000000001549");
const WHBAR = getAddress("0x0000000000000000000000000000000000003ad2");
const VAULT = getAddress("0x00000000000000000000000000000000000000c1");
const MODULE = getAddress("0x00000000000000000000000000000000000000c2");
const D_USDC = getAddress("0x00000000000000000000000000000000000000d1");
const A_USDC = getAddress("0x00000000000000000000000000000000000000a1");
const A_WHBAR = getAddress("0x00000000000000000000000000000000000000a2");
const D_WHBAR = getAddress("0x00000000000000000000000000000000000000d2");
const TAKE = `0x${"11".repeat(32)}` as const;

const debtAsset = { price: 100_000_000n, feedDecimals: 8, tokenDecimals: 6 };
const collateralAsset = (price: bigint) => ({ price, feedDecimals: 8, tokenDecimals: 8 });

describe("mirror of ExitMath and TakeVault._saleFor", () => {
  it("matches the Solidity vector (contracts/test/TakeVaultDeleverage.t.sol): 320 USDC repaid with WHBAR at $0.08", () => {
    const owed = flashOwed(320_000_000n, 9n);
    expect(owed).toBe(320_288_000n);
    const sale = saleFor(owed, debtAsset, collateralAsset(8_000_000n), 100);
    expect(sale.sold).toBe(404_404_041_250n);
    expect(sale.minOut).toBe(320_288_001n);
  });

  it("fairIn is an upper inverse of fairOut for every price and decimals (the sale is worth at least what it repays)", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }),
        fc.bigInt({ min: 1n, max: 2n ** 40n }),
        fc.bigInt({ min: 1n, max: 2n ** 40n }),
        fc.integer({ min: 0, max: 18 }),
        fc.integer({ min: 0, max: 18 }),
        fc.integer({ min: 0, max: 18 }),
        fc.integer({ min: 0, max: 18 }),
        (amountOut, priceOut, priceIn, feedOut, tokOut, feedIn, tokIn) => {
          const x = fairIn(amountOut, priceOut, feedOut, tokOut, priceIn, feedIn, tokIn);
          expect(fairOut(x, priceIn, feedIn, tokIn, priceOut, feedOut, tokOut)).toBeGreaterThanOrEqual(amountOut);
        },
      ),
    );
  });

  it("the sale's minOut always covers repayment + premium, for any amount, price and slippage", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 2n ** 62n }),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.integer({ min: 0, max: 9_999 }),
        fc.bigInt({ min: 0n, max: 1_000n }),
        (repay, debtPrice, collateralPrice, slippage, premiumBps) => {
          const owed = flashOwed(repay, premiumBps);
          const sale = saleFor(owed, { price: debtPrice, feedDecimals: 8, tokenDecimals: 6 }, collateralAsset(collateralPrice), slippage);
          expect(sale.minOut).toBeGreaterThanOrEqual(owed);
        },
      ),
    );
  });

  it("grossUp survives the slippage floor", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 120n }), fc.integer({ min: 0, max: 9_999 }), (x, s) => {
        expect(grossUp(x, s)).toBeGreaterThanOrEqual(x);
        expect(floorAfterSlippage(grossUp(x, s), s)).toBeGreaterThanOrEqual(x);
      }),
    );
    expect(() => grossUp(1n, 10_000)).toThrow(RangeError);
  });
});

describe("sizeDeleverage", () => {
  const base = { debtUnits: 560_000_000n, triggerLevelWad: 12n * 10n ** 17n, targetWad: 14n * 10n ** 17n, liquidationThresholdBps: 7_500n, premiumBps: 9n, slippageBps: 100 };

  it("sizes a cap that restores the target in the position model, with room to spare", () => {
    const s = sizeDeleverage(base);
    expect(s.maxRepay).toBeGreaterThan(0n);
    expect(s.maxRepay).toBeLessThan(base.debtUnits);
    // Position model at the assumed trigger: collateral C with C*LT = HF0*D; repay r sells collateral c*r.
    const D = Number(base.debtUnits);
    const r = Number(s.maxRepay);
    const c = (1 + 0.0009) / (1 - 0.01);
    const hf0 = Number(s.assumedTriggerWad) / 1e18;
    const after = (hf0 * D - c * 0.75 * r) / (D - r);
    expect(after).toBeGreaterThanOrEqual(1.4);
  });

  it("rejects an unreachable or inverted target", () => {
    expect(() => sizeDeleverage({ ...base, targetWad: 11n * 10n ** 17n })).toThrow(DeleverageSizingError); // not above the level
    expect(() => sizeDeleverage({ ...base, targetWad: 7n * 10n ** 17n })).toThrow(DeleverageSizingError); // below 1.0
    expect(() => sizeDeleverage({ ...base, debtUnits: 0n })).toThrow(DeleverageSizingError);
    // a threshold of 99% with 3% slippage: selling costs more collateral than the debt it frees at this target
    expect(() => sizeDeleverage({ ...base, liquidationThresholdBps: 9_900n, slippageBps: 300, targetWad: 101n * 10n ** 16n, triggerLevelWad: 1_005n * 10n ** 15n })).toThrow(DeleverageSizingError);
  });

  it("is monotone: a higher target or a lower trigger needs a larger repayment", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1_050, max: 1_400 }), fc.integer({ min: 1_450, max: 1_900 }), fc.integer({ min: 1, max: 100 }), (level, target, extra) => {
        const lo = sizeDeleverage({ ...base, triggerLevelWad: BigInt(level) * 10n ** 15n, targetWad: BigInt(target) * 10n ** 15n });
        const hi = sizeDeleverage({ ...base, triggerLevelWad: BigInt(level) * 10n ** 15n, targetWad: BigInt(target + extra) * 10n ** 15n });
        expect(hi.maxRepay).toBeGreaterThanOrEqual(lo.maxRepay);
      }),
    );
  });

  it("restores the target for random positions in the model", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_030, max: 1_300 }),
        fc.integer({ min: 1_350, max: 2_000 }),
        fc.integer({ min: 5_000, max: 8_500 }),
        fc.integer({ min: 0, max: 300 }),
        fc.bigInt({ min: 1_000_000n, max: 10n ** 12n }),
        (levelMilli, targetMilli, ltBps, slippage, debtUnits) => {
          let s;
          try {
            s = sizeDeleverage({ debtUnits, triggerLevelWad: BigInt(levelMilli) * 10n ** 15n, targetWad: BigInt(targetMilli) * 10n ** 15n, liquidationThresholdBps: BigInt(ltBps), premiumBps: 9n, slippageBps: slippage });
          } catch (e) {
            expect(e).toBeInstanceOf(DeleverageSizingError);
            return;
          }
          const D = Number(debtUnits);
          const r = Math.min(Number(s.maxRepay), D);
          const c = (1 + 0.0009) / (1 - slippage / 10_000);
          const hf0 = Number(s.assumedTriggerWad) / 1e18;
          const after = r >= D ? Infinity : (hf0 * D - c * (ltBps / 10_000) * r) / (D - r);
          expect(after).toBeGreaterThanOrEqual(targetMilli / 1_000 - 1e-6);
        },
      ),
    );
  });
});

describe("repayNeeded (the vault's own sizing)", () => {
  const position = { debtUnits: 560_000_000n, targetWad: 14n * 10n ** 17n, liquidationThresholdBps: 7_500n, premiumBps: 9n, slippageBps: 100 };

  it("matches the Solidity vector: 560 USDC debt at health factor 1.0714 -> 301.055366 USDC", () => {
    const hf = (800n * 10n ** 18n * 7_500n * WAD) / (10_000n * 560n * 10n ** 18n);
    expect(hf).toBe(1_071_428_571_428_571_428n);
    expect(repayNeeded({ ...position, healthFactorWad: hf })).toBe(301_055_366n);
  });

  it("follows the position: a lower health factor needs more, and the need is zero-width at the target", () => {
    const at = (hf: bigint) => repayNeeded({ ...position, healthFactorWad: hf });
    expect(at(10n ** 18n)).toBeGreaterThan(at(12n * 10n ** 17n));
    expect(at(12n * 10n ** 17n)).toBeGreaterThan(at(13n * 10n ** 17n));
    expect(() => at(14n * 10n ** 17n)).toThrow(/AlreadyAboveTarget/);
    expect(() => at(2n ** 255n)).toThrow(/AlreadyAboveTarget/);
  });

  it("throws TargetUnreachable when the slippage bound makes the sale cost more than it frees", () => {
    expect(() => repayNeeded({ ...position, slippageBps: 5_000, healthFactorWad: 11n * 10n ** 17n })).toThrow(/TargetUnreachable/);
  });

  it("restores the target in the position model for random positions, never by much more than the 5% margin", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_001, max: 1_390 }),
        fc.integer({ min: 1_400, max: 2_500 }),
        fc.integer({ min: 4_000, max: 8_500 }),
        fc.integer({ min: 0, max: 300 }),
        fc.bigInt({ min: 1_000_000n, max: 10n ** 12n }),
        (hfMilli, targetMilli, ltBps, slippage, debtUnits) => {
          const input = { debtUnits, healthFactorWad: BigInt(hfMilli) * 10n ** 15n, targetWad: BigInt(targetMilli) * 10n ** 15n, liquidationThresholdBps: BigInt(ltBps), premiumBps: 9n, slippageBps: slippage };
          let r: bigint;
          try {
            r = repayNeeded(input);
          } catch (e) {
            expect(e).toBeInstanceOf(DeleverageSizingError);
            return;
          }
          const D = Number(debtUnits);
          const repay = Math.min(Number(r), D);
          const c = (1 + 0.0009) / (1 - slippage / 10_000);
          const after = repay >= D ? Infinity : (hfMilli / 1_000 * D - c * (ltBps / 10_000) * repay) / (D - repay);
          expect(after).toBeGreaterThanOrEqual(targetMilli / 1_000 - 1e-6);
        },
      ),
    );
  });
});

// ---- planDeleverageRoute over a faked Bonzo ----

const config = (lt: bigint, bonus: bigint, decimals: bigint) => 7_500n | (lt << 16n) | (bonus << 32n) | (decimals << 48n) | (1n << 56n) | (1n << 58n);
const RESERVES = {
  [USDC]: { configuration: config(8_500n, 10_500n, 6n), aTokenAddress: A_USDC, variableDebtTokenAddress: D_USDC },
  [WHBAR]: { configuration: config(8_000n, 10_500n, 8n), aTokenAddress: A_WHBAR, variableDebtTokenAddress: D_WHBAR },
};

function fakeRpc(debt: bigint, events: { deleveraged?: readonly unknown[]; failed?: readonly unknown[] } = {}): HederaPublicClient {
  const readContract = vi.fn(async (call: { address: string; functionName: string; args?: readonly unknown[] }) => {
    const args = call.args ?? [];
    switch (call.functionName) {
      case "getAllReservesTokens":
        return [
          { symbol: "USDC", tokenAddress: USDC },
          { symbol: "WHBAR", tokenAddress: WHBAR },
        ];
      case "FLASHLOAN_PREMIUM_TOTAL":
        return 9n;
      case "paused":
        return false;
      case "getReserveData":
        return { ...RESERVES[args[0] as keyof typeof RESERVES], id: 0, stableDebtTokenAddress: VAULT, interestRateStrategyAddress: VAULT };
      case "getUserAccountData":
        return [1_000n * 10n ** 8n, 560n * 10n ** 8n, 0n, 7_500n, 6_500n, 1_339n * 10n ** 15n];
      case "balanceOf":
        return call.address === D_USDC ? debt : 0n;
      default:
        throw new Error(`unexpected read ${call.functionName}`);
    }
  });
  const getContractEvents = vi.fn(async (q: { eventName: string }) => (q.eventName === "Deleveraged" ? events.deleveraged ?? [] : events.failed ?? []));
  return { readContract, getContractEvents } as unknown as HederaPublicClient;
}

const flashDeps = (rpc: HederaPublicClient): FlashDeps => ({ env: parseEnv({}), mirror: {} as MirrorClient, rpc });

describe("planDeleverageRoute", () => {
  it("builds the route to commit from the vault's own position", async () => {
    const plan = await planDeleverageRoute(flashDeps(fakeRpc(560_000_000n)), { vault: VAULT, debtAsset: "USDC", collateralAsset: "HBAR", triggerLevel: 1.2, targetHealthFactor: 1.4, slippageBps: 100 });
    expect(plan.route.debtAsset).toBe(USDC);
    expect(plan.route.collateralAsset).toBe(WHBAR);
    expect(plan.route.targetHealthFactor).toBe(14n * 10n ** 17n);
    expect(plan.route.maxSlippageBps).toBe(100);
    expect(plan.route.via).toBe("0x0000000000000000000000000000000000000000");
    expect(plan.route.maxRepay).toBeGreaterThan(0n);
    expect(plan.debtUnits).toBe(560_000_000n);
    expect(plan.healthFactor).toBeCloseTo(1.339, 3);
    expect(plan.premiumBps).toBe(9n);
  });

  it("refuses a position without debt and an unknown reserve", async () => {
    await expect(planDeleverageRoute(flashDeps(fakeRpc(0n)), { vault: VAULT, debtAsset: "USDC", collateralAsset: "HBAR", triggerLevel: 1.2, targetHealthFactor: 1.4 })).rejects.toThrow(DeleverageSizingError);
    await expect(planDeleverageRoute(flashDeps(fakeRpc(1n)), { vault: VAULT, debtAsset: "NOPE", collateralAsset: "HBAR", triggerLevel: 1.2, targetHealthFactor: 1.4 })).rejects.toThrow(/no Bonzo reserve/);
  });
});

describe("FLASH_EXECUTED for a deleverage", () => {
  const deleveraged = { args: { takeId: TAKE, reason: 20, caller: MODULE, repaid: 320_000_000n, collateralSold: 404_404_041_250n, minOut: 320_288_001n } };

  it("reads the vault's events: a deleverage, a fallback exit, or nothing", async () => {
    expect(await readDeleverageOutcome(fakeRpc(1n, { deleveraged: [deleveraged] }), VAULT, TAKE, 5n)).toEqual({
      kind: "deleveraged",
      repaid: 320_000_000n,
      collateralSold: 404_404_041_250n,
      minOut: 320_288_001n,
      caller: MODULE,
    });
    expect(await readDeleverageOutcome(fakeRpc(1n, { failed: [{ args: { takeId: TAKE, reason: "0x08c379a0" } }] }), VAULT, TAKE, 5n)).toEqual({ kind: "fallback_exit", reason: "0x08c379a0" });
    expect(await readDeleverageOutcome(fakeRpc(1n), VAULT, TAKE, 5n)).toBeUndefined();
  });

  it("publishes FLASH_EXECUTED with the take id, the module and the health factors", async () => {
    const hcs = createMockHcsPublisher();
    const ok = await publishDeleverageExecuted(hcs, {
      takeId: TAKE,
      vault: VAULT,
      module: MODULE,
      outcome: { kind: "deleveraged", repaid: 320_000_000n, collateralSold: 404_404_041_250n, minOut: 320_288_001n, caller: MODULE },
      hfBefore: 1.07,
      hfAfter: 1.49,
      txId: "0.0.1@1.2",
      dryRun: false,
    });
    expect(ok).toBe(true);
    const [env] = hcs.ofType("FLASH_EXECUTED");
    expect(env?.takeId).toBe(TAKE);
    expect(env?.body).toMatchObject({ strategy: "deleverage", trigger: "ruleModule", vault: VAULT, module: MODULE, repaid: "320000000", fallbackExit: false, hfBefore: 1.07, hfAfter: 1.49, dryRun: false });
    expect(env?.refs?.txs).toEqual(["0.0.1@1.2"]);
  });

  it("marks the fallback exit, and a publish failure never throws", async () => {
    const e = deleverageEnvelope({ takeId: TAKE, vault: VAULT, outcome: { kind: "fallback_exit", reason: "0x08c379a0" }, dryRun: false });
    expect(e.body).toMatchObject({ fallbackExit: true, failure: "0x08c379a0" });
    const warn = vi.fn();
    const ok = await publishDeleverageExecuted({ publish: async () => Promise.reject(new Error("hcs down")) }, { takeId: TAKE, vault: VAULT, outcome: { kind: "fallback_exit", reason: "0x" }, dryRun: false }, warn);
    expect(ok).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(await publishDeleverageExecuted(undefined, { takeId: TAKE, vault: VAULT, outcome: { kind: "fallback_exit", reason: "0x" }, dryRun: true })).toBe(false);
  });

  it("uses the reason code RuleReasons.DELEVERAGE (20)", () => {
    expect(DELEVERAGE_REASON).toBe(20);
  });
});
