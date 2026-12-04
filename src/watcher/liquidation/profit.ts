// Profit filter of the liquidation monitor: liquidation bonus - flash premium - swap impact, against minProfit.
import { liquidationProfitEstimate, maxLiquidatable, type LiquidationEstimate } from "../../flash/math.js";

export const DEFAULT_IMPACT_BPS = 100;

export interface ProfitInput {
  /** Variable debt of the borrower in the debt asset (base units). */
  userDebt: bigint;
  /** Flash amount the caller is willing to use; the close factor caps it further. */
  maxFlash?: bigint;
  liquidationBonusBps: number;
  premiumBps: bigint;
  impactBps?: number;
  minProfit: bigint;
}

export interface ProfitDecision {
  execute: boolean;
  debtToCover: bigint;
  estimate: LiquidationEstimate;
  reason?: string;
}

/** Pre-filter: executes only when the estimated profit clears minProfit. planFlash re-checks with the real router quote. */
export function evaluateLiquidation(input: ProfitInput): ProfitDecision {
  const cap = maxLiquidatable(input.userDebt);
  const debtToCover = input.maxFlash !== undefined && input.maxFlash < cap ? input.maxFlash : cap;
  const estimate = liquidationProfitEstimate({
    debtToCover,
    liquidationBonusBps: input.liquidationBonusBps,
    premiumBps: input.premiumBps,
    impactBps: input.impactBps ?? DEFAULT_IMPACT_BPS,
  });
  if (debtToCover === 0n) return { execute: false, debtToCover, estimate, reason: "nothing to cover" };
  if (estimate.profit < input.minProfit) {
    return { execute: false, debtToCover, estimate, reason: `estimated profit ${estimate.profit} is below minProfit ${input.minProfit}` };
  }
  return { execute: true, debtToCover, estimate };
}
