// What a rule module's scheduled self-checks cost (S4, HSS). Pure: the API shows it to users, the installer and the factory size the
// reserve they send a new module with it.
//
// Testnet measurements (2026-12-06): a module-frame HSS schedule ran at its booked second; the scheduled poke cost 2.58 HBAR; HSS holds
// POKE_GAS_LIMIT x gas price from the payer (the module) up front (4M gas x 181 tinybar = 7.24 HBAR) or the call fails with
// INSUFFICIENT_PAYER_BALANCE. The module itself refuses to book below MIN_RESERVE (8 HBAR, RuleSchedule.sol).
import { CHECK_INTERVAL_MAX_SEC, CHECK_INTERVAL_MIN_SEC } from "../shared/schemas.js";

/** RuleSchedule.POKE_GAS_LIMIT. */
export const POKE_GAS_LIMIT = 4_000_000n;
/** HBAR one scheduled check costs (measured 2.58, rounded up). */
export const HBAR_PER_CHECK = 2.6;
/** RuleSchedule.MIN_RESERVE in HBAR: the module does not book a schedule below this balance. */
export const MIN_RESERVE_HBAR = 8;
/** Interval when neither the take nor the profile names one. */
export const DEFAULT_CHECK_INTERVAL_SEC = 3_600;
/** Gas price (tinybars) when eth_gasPrice cannot be read: the testnet measurement. */
export const FALLBACK_GAS_PRICE_TINYBAR = 181n;
const WEI_PER_TINYBAR = 10_000_000_000n;
const TINYBAR_PER_HBAR = 100_000_000;

export interface CheckCostInput {
  /** eth_gasPrice (weibar per gas). */
  gasPriceWeibar: bigint | number | string;
  /** Seconds between checks (the module's pokeInterval). */
  intervalSec: number;
  /** Seconds the take is expected to live (thesis horizon, or until its timeAfter deadline). */
  horizonSec: number;
  /** Cap on the reserve (HBAR), e.g. RULE_RESERVE_MAX_HBAR. Default: no cap. */
  maxReserveHbar?: number;
  /** Override the per-check cost (HBAR). */
  hbarPerCheck?: number;
}

export interface CheckCost {
  hbarPerCheck: number;
  /** What the module must hold up front for one scheduled poke: POKE_GAS_LIMIT x gas price (HBAR). */
  upfrontHbar: number;
  /** Checks over the horizon (at least one). */
  checks: number;
  /** Checks the reserve pays for (`checks`, lowered to fit `maxReserveHbar`). */
  checksToFund: number;
  /** HBAR to send the module: max(MIN_RESERVE, upfront + checksToFund x hbarPerCheck), capped by `maxReserveHbar`. */
  reserveHbar: number;
  reserveTinybar: bigint;
  /** HBAR per day at this interval. */
  perDay: number;
  /** The cap lowered the reserve below what the whole horizon needs. */
  capped: boolean;
}

const round8 = (hbar: number): number => Math.round(hbar * TINYBAR_PER_HBAR) / TINYBAR_PER_HBAR;

/** Tinybars per gas from an eth_gasPrice answer (weibar), rounded up. */
export function gasPriceTinybar(gasPriceWeibar: bigint | number | string): bigint {
  const wei = BigInt(gasPriceWeibar);
  if (wei < 0n) throw new RangeError("negative gas price");
  return (wei + WEI_PER_TINYBAR - 1n) / WEI_PER_TINYBAR;
}

/** The cost of checking a take on-chain every `intervalSec` seconds for `horizonSec` seconds, and the reserve to fund the module with. */
export function estimateCheckCost(input: CheckCostInput): CheckCost {
  const { intervalSec, horizonSec } = input;
  if (!Number.isFinite(intervalSec) || intervalSec < CHECK_INTERVAL_MIN_SEC || intervalSec > CHECK_INTERVAL_MAX_SEC) {
    throw new RangeError(`check interval ${intervalSec}s outside ${CHECK_INTERVAL_MIN_SEC}..${CHECK_INTERVAL_MAX_SEC} s`);
  }
  if (!Number.isFinite(horizonSec) || horizonSec < 0) throw new RangeError(`invalid horizon ${horizonSec}s`);
  const hbarPerCheck = input.hbarPerCheck ?? HBAR_PER_CHECK;
  const upfrontHbar = Number(POKE_GAS_LIMIT * gasPriceTinybar(input.gasPriceWeibar)) / TINYBAR_PER_HBAR;
  const checks = Math.max(1, Math.ceil(horizonSec / intervalSec));
  let checksToFund = checks;
  const cap = input.maxReserveHbar;
  if (cap !== undefined) {
    const fit = Math.floor((cap - upfrontHbar) / hbarPerCheck);
    checksToFund = Math.max(0, Math.min(checks, fit));
  }
  let reserveHbar = Math.max(MIN_RESERVE_HBAR, upfrontHbar + checksToFund * hbarPerCheck);
  if (cap !== undefined) reserveHbar = Math.min(reserveHbar, Math.max(cap, MIN_RESERVE_HBAR));
  reserveHbar = round8(reserveHbar);
  return {
    hbarPerCheck,
    upfrontHbar: round8(upfrontHbar),
    checks,
    checksToFund,
    reserveHbar,
    reserveTinybar: BigInt(Math.round(reserveHbar * TINYBAR_PER_HBAR)),
    perDay: round8((86_400 / intervalSec) * hbarPerCheck),
    capped: checksToFund < checks,
  };
}

/**
 * Seconds a take's rule module should be funded for: until its earliest timeAfter deadline when it has one (the module exits there),
 * else the thesis horizon, else `fallbackSec`.
 */
export function horizonSecFor(input: { nowSec: number; deadlineUnix?: number; horizonDays?: number; fallbackSec?: number }): number {
  if (input.deadlineUnix !== undefined && input.deadlineUnix > input.nowSec) return input.deadlineUnix - input.nowSec;
  if (input.horizonDays !== undefined && input.horizonDays > 0) return Math.round(input.horizonDays * 86_400);
  return input.fallbackSec ?? 30 * 86_400;
}
