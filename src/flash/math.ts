// Pure flash-loan arithmetic (bigint, no I/O). Mirrors contracts/src/libraries/FlashMath.sol.
export const BPS = 10_000n;
export const WAD = 10n ** 18n;
export const MAX_UINT256 = 2n ** 256n - 1n;
/** Aave v2 MAX_LIQUIDATION_CLOSE_FACTOR_PERCENT: at most 50% of one debt asset per liquidation call. */
export const CLOSE_FACTOR_BPS = 5_000n;

export function ceilDiv(x: bigint, y: bigint): bigint {
  if (y <= 0n) throw new RangeError("ceilDiv: divisor must be positive");
  return x === 0n ? 0n : (x - 1n) / y + 1n;
}

/** Premium the pool charges: floor(amount * bps / 10_000) (Aave v2 rounds down). */
export function premiumFloor(amount: bigint, premiumBps: bigint): bigint {
  return (amount * premiumBps) / BPS;
}

/** Premium rounded up; the executor repays with this so it never underpays the pool. */
export function premiumCeil(amount: bigint, premiumBps: bigint): bigint {
  return ceilDiv(amount * premiumBps, BPS);
}

/** Amount that must be repaid: loan plus the rounded-up premium. Always >= amount + premiumFloor. */
export function repayAmount(amount: bigint, premiumBps: bigint): bigint {
  return amount + premiumCeil(amount, premiumBps);
}

/** Router quote minus slippage, rounded down. Never exceeds the quote. */
export function applySlippage(quote: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) throw new RangeError("slippageBps must be an integer in 0..10000");
  return (quote * (BPS - BigInt(slippageBps))) / BPS;
}

/** Input needed to receive `amountOut` after slippage: ceil(amountIn * 10_000 / (10_000 - slippage)). */
export function grossUpForSlippage(amountIn: bigint, slippageBps: number): bigint {
  if (slippageBps >= 10_000) throw new RangeError("slippageBps must be below 10000");
  return ceilDiv(amountIn * BPS, BPS - BigInt(slippageBps));
}

export interface ReserveConfig {
  ltvBps: number;
  liquidationThresholdBps: number;
  /** Aave encoding: 10500 means the liquidator receives 105% of the debt value (5% bonus). */
  liquidationBonusBps: number;
  decimals: number;
  active: boolean;
  frozen: boolean;
  borrowingEnabled: boolean;
}

/** Decodes the Aave v2 ReserveConfigurationMap bit layout. */
export function parseReserveConfig(configuration: bigint): ReserveConfig {
  const field = (shift: bigint, bits: bigint): number => Number((configuration >> shift) & ((1n << bits) - 1n));
  const bit = (shift: bigint): boolean => ((configuration >> shift) & 1n) === 1n;
  return {
    ltvBps: field(0n, 16n),
    liquidationThresholdBps: field(16n, 16n),
    liquidationBonusBps: field(32n, 16n),
    decimals: field(48n, 8n),
    active: bit(56n),
    frozen: bit(57n),
    borrowingEnabled: bit(58n),
  };
}

/** Health factor as a WAD from base-currency values; undefined when there is no debt. */
export function healthFactorWad(collateralBase: bigint, debtBase: bigint, liquidationThresholdBps: bigint): bigint | undefined {
  if (debtBase === 0n) return undefined;
  return (collateralBase * liquidationThresholdBps * WAD) / (debtBase * BPS);
}

/** WAD health factor as a decimal; the pool reports uint256.max for "no debt", which maps to null. */
export function wadToDecimal(wad: bigint): number | null {
  if (wad >= MAX_UINT256 / 2n) return null;
  const whole = wad / WAD;
  const frac = wad % WAD;
  return Number(whole) + Number(frac) / 1e18;
}

/** Decimal health factor (e.g. 1.25) to WAD, rounded up so the on-chain minimum is never below the requested one. */
export function decimalToWadCeil(value: number): bigint {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError("health factor must be a positive finite number");
  const micro = BigInt(Math.ceil(value * 1e9));
  return micro * 10n ** 9n;
}

/** Value of `amount` base units in the oracle's base currency: amount * price / 10^decimals. */
export function toBaseValue(amount: bigint, priceBase: bigint, decimals: number): bigint {
  return (amount * priceBase) / 10n ** BigInt(decimals);
}

/** Inverse: base-currency value to base units of an asset. */
export function fromBaseValue(value: bigint, priceBase: bigint, decimals: number): bigint {
  if (priceBase <= 0n) throw new RangeError("price must be positive");
  return (value * 10n ** BigInt(decimals)) / priceBase;
}

/** Collateral / equity in bps, rounded up; undefined when debt >= collateral. */
export function leverageBps(collateralBase: bigint, debtBase: bigint): bigint | undefined {
  if (debtBase >= collateralBase) return undefined;
  const equity = collateralBase - debtBase;
  return ceilDiv(collateralBase * BPS, equity);
}

/** Largest debt amount one liquidation call may repay. */
export function maxLiquidatable(userDebt: bigint): bigint {
  return (userDebt * CLOSE_FACTOR_BPS) / BPS;
}

/** Collateral units a liquidator seizes for `debtToCover`: value-equivalent plus the liquidation bonus (Aave v2 formula). */
export function collateralSeized(args: {
  debtToCover: bigint;
  debtPrice: bigint;
  collateralPrice: bigint;
  debtDecimals: number;
  collateralDecimals: number;
  liquidationBonusBps: number;
}): bigint {
  const { debtToCover, debtPrice, collateralPrice, debtDecimals, collateralDecimals, liquidationBonusBps } = args;
  if (collateralPrice <= 0n) throw new RangeError("collateral price must be positive");
  const numerator = debtPrice * debtToCover * 10n ** BigInt(collateralDecimals) * BigInt(liquidationBonusBps);
  const denominator = collateralPrice * 10n ** BigInt(debtDecimals) * BPS;
  return numerator / denominator;
}

export interface LiquidationEstimate {
  /** Debt-asset value of the seized collateral (debtToCover * bonus). */
  seizedValue: bigint;
  /** What the swap returns after price impact. */
  swapOut: bigint;
  premium: bigint;
  /** swapOut - debtToCover - premium; negative when unprofitable. */
  profit: bigint;
}

/**
 * Profit of a flash liquidation in debt-asset units: liquidation bonus - flash premium - swap impact.
 * `impactBps` is the total shortfall of the swap output against the oracle value of the seized collateral
 * (price impact, pool fee and testnet pool drift).
 */
export function liquidationProfitEstimate(args: {
  debtToCover: bigint;
  liquidationBonusBps: number;
  premiumBps: bigint;
  impactBps: number;
}): LiquidationEstimate {
  const { debtToCover, liquidationBonusBps, premiumBps, impactBps } = args;
  const seizedValue = (debtToCover * BigInt(liquidationBonusBps)) / BPS;
  const swapOut = applySlippage(seizedValue, impactBps);
  const premium = premiumCeil(debtToCover, premiumBps);
  return { seizedValue, swapOut, premium, profit: swapOut - debtToCover - premium };
}

/** Profit when the real swap output is known. */
export function liquidationProfit(swapOut: bigint, debtToCover: bigint, premiumBps: bigint): bigint {
  return swapOut - repayAmount(debtToCover, premiumBps);
}

export interface CollateralDelta {
  /** Signed change of this collateral in base-currency value. */
  valueBase: bigint;
  /** Liquidation threshold of the asset in bps. */
  thresholdBps: number;
}

/**
 * Projects the health factor (WAD) after a strategy. The account's weighted threshold is kept and each collateral change is
 * weighted by its own asset threshold. Undefined when no debt remains.
 */
export function projectHealthFactor(
  state: { collateralBase: bigint; debtBase: bigint; liquidationThresholdBps: bigint },
  collateralDeltas: readonly CollateralDelta[],
  debtDeltaBase: bigint,
): bigint | undefined {
  const debt = state.debtBase + debtDeltaBase;
  if (debt <= 0n) return undefined;
  let weighted = state.collateralBase * state.liquidationThresholdBps;
  for (const d of collateralDeltas) weighted += d.valueBase * BigInt(d.thresholdBps);
  if (weighted < 0n) weighted = 0n;
  return (weighted * WAD) / (debt * BPS);
}

/** Swap minimum: quote minus slippage, but never below `floor` (e.g. the amount the repayment needs) and never above the quote. */
export function swapMinOut(quote: bigint, slippageBps: number, floor = 1n): bigint {
  const slipped = applySlippage(quote, slippageBps);
  const wanted = slipped > floor ? slipped : floor;
  return wanted > quote ? quote : wanted;
}
