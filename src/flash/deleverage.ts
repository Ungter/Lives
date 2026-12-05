// Rule-module-triggered flash deleverage (S7, PROPOSAL 6.8 / 6.18): size and encode the `DeleverageRoute` a take commits on its TakeVault,
// mirror the vault's on-chain sale math (so a plan can be checked against `vault.previewDeleverage`), and record what a poke did as a
// FLASH_EXECUTED envelope carrying the take id. Pure except `planDeleverageRoute` / `readDeleverageOutcome` (reads) and
// `publishDeleverageExecuted` (HCS, dry-run aware through the publisher).
//
// Division of labour. Off-chain (here): how big the cap is. On-chain (TakeVault.deleverage): the exact repayment (min of the cap and the
// vault's debt), the collateral sold and its minOut (both from the Chainlink prices), the target health factor check (FlashExecutor).
import { getAddress, type Address, type Hex } from "viem";
import { buildEnvelope } from "../hcs/envelope.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { HcsPublisher } from "../shared/ports.js";
import { TakeIdSchema, type JsonObject } from "../shared/schemas.js";
import { takeVaultAbi } from "../vault/abis.js";
import { VAULT_DELEVERAGE_REASON, type VaultDeleverageRoute } from "../vault/encode.js";
import { findReserve, readBonzoMarket, readTokenBalance, readUserAccountData } from "./bonzo.js";
import type { FlashDeps } from "./deps.js";
import { MAX_UINT256, wadToDecimal } from "./math.js";

export const DELEVERAGE_REASON = VAULT_DELEVERAGE_REASON;

const BPS = 10_000n;
const WAD = 10n ** 18n;
const ceilDiv = (x: bigint, y: bigint): bigint => (x === 0n ? 0n : (x - 1n) / y + 1n);
const pow10 = (e: number): bigint => 10n ** BigInt(e);

// ---------------------------------------------------------------------------------------------
// Mirror of contracts/src/libraries/ExitMath.sol (fairIn, grossUp, fairOut, minOut) and of TakeVault._saleFor
// ---------------------------------------------------------------------------------------------

/** `ExitMath.fairOut`: floor(amountIn * priceIn * 10^(feedDecOut + tokDecOut) / (priceOut * 10^(feedDecIn + tokDecIn))). */
export function fairOut(amountIn: bigint, priceIn: bigint, feedDecIn: number, tokDecIn: number, priceOut: bigint, feedDecOut: number, tokDecOut: number): bigint {
  if (priceOut === 0n) throw new RangeError("price is zero");
  const e = feedDecOut + tokDecOut;
  const d = feedDecIn + tokDecIn;
  return e >= d ? (amountIn * priceIn * pow10(e - d)) / priceOut : (amountIn * priceIn) / (priceOut * pow10(d - e));
}

/** `ExitMath.fairIn`: the least token-in amount worth at least `amountOut` of token-out (rounded up). */
export function fairIn(amountOut: bigint, priceOut: bigint, feedDecOut: number, tokDecOut: number, priceIn: bigint, feedDecIn: number, tokDecIn: number): bigint {
  if (priceIn === 0n) throw new RangeError("price is zero");
  const e = feedDecOut + tokDecOut;
  const d = feedDecIn + tokDecIn;
  return d >= e ? ceilDiv(amountOut * priceOut * pow10(d - e), priceIn) : ceilDiv(amountOut * priceOut, priceIn * pow10(e - d));
}

/** `ExitMath.grossUp`: ceil(amount * 10_000 / (10_000 - slippageBps)). */
export function grossUp(amount: bigint, slippageBps: number): bigint {
  if (slippageBps < 0 || slippageBps >= 10_000) throw new RangeError(`slippage ${slippageBps} bps is out of range`);
  return ceilDiv(amount * BPS, BPS - BigInt(slippageBps));
}

/** `ExitMath.minOut`: ceil(fair * (10_000 - slippageBps) / 10_000). */
export function floorAfterSlippage(fair: bigint, slippageBps: number): bigint {
  const scaled = fair * (BPS - BigInt(slippageBps));
  return scaled === 0n ? 0n : (scaled - 1n) / BPS + 1n;
}

/** What the flash executor must hold to repay `repay`: the loan plus the premium rounded up (`FlashMath.repayAmount` with the pool's rate). */
export const flashOwed = (repay: bigint, premiumBps: bigint): bigint => repay + ceilDiv(repay * premiumBps, BPS);

/** One Chainlink-priced asset as the vault holds it (`setFeed`: the feed's answer, its decimals, the token's decimals). */
export interface PricedAsset {
  price: bigint;
  feedDecimals: number;
  tokenDecimals: number;
}

export interface SalePlan {
  /** Collateral base units the vault sells. */
  sold: bigint;
  /** The sale's on-chain floor, in debt base units; at least `owed`. */
  minOut: bigint;
  owed: bigint;
}

/** `TakeVault._saleFor`: sell the collateral that covers `owed` (repayment + premium) grossed up by the slippage; minOut from the same prices. */
export function saleFor(owed: bigint, debt: PricedAsset, collateral: PricedAsset, slippageBps: number): SalePlan {
  const sold = fairIn(grossUp(owed, slippageBps), debt.price, debt.feedDecimals, debt.tokenDecimals, collateral.price, collateral.feedDecimals, collateral.tokenDecimals);
  const fair = fairOut(sold, collateral.price, collateral.feedDecimals, collateral.tokenDecimals, debt.price, debt.feedDecimals, debt.tokenDecimals);
  return { sold, minOut: floorAfterSlippage(fair, slippageBps), owed };
}

// ---------------------------------------------------------------------------------------------
// Sizing
// ---------------------------------------------------------------------------------------------

/** TakeVault's DELEVERAGE_MARGIN_BPS: extra repayment on top of the exact need (interest accrued before the swap, rounding). */
export const ON_CHAIN_MARGIN_BPS = 500n;

/**
 * `TakeVault._repayNeeded`, bit for bit: the debt units the vault repays (before the committed cap and the debt itself clamp it) so the
 * health factor reaches `targetWad`, from the pool's CURRENT health factor and weighted liquidation threshold. Throws like the vault reverts:
 * `AlreadyAboveTarget` (health factor at or above the target) and `TargetUnreachable` (the sale costs more collateral than it frees).
 */
export function repayNeeded(input: { debtUnits: bigint; healthFactorWad: bigint; targetWad: bigint; liquidationThresholdBps: bigint; premiumBps: bigint; slippageBps: number }): bigint {
  if (input.healthFactorWad >= input.targetWad) throw new DeleverageSizingError("AlreadyAboveTarget: the health factor is at or above the target");
  const costWad = ((BPS + input.premiumBps) * input.liquidationThresholdBps * WAD) / ((BPS - BigInt(input.slippageBps)) * BPS);
  if (input.targetWad <= costWad) throw new DeleverageSizingError("TargetUnreachable: selling collateral at the slippage bound costs more than it frees");
  const fraction = ceilDiv((input.targetWad - input.healthFactorWad) * WAD, input.targetWad - costWad);
  const exact = ceilDiv(input.debtUnits * fraction, WAD);
  return ceilDiv(exact * (BPS + ON_CHAIN_MARGIN_BPS), BPS);
}

export class DeleverageSizingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeleverageSizingError";
  }
}

export interface SizeDeleverageInput {
  /** The vault's outstanding variable debt in debt-asset base units. */
  debtUnits: bigint;
  /** The health factor (WAD) the HealthFactorBelow rule fires below. */
  triggerLevelWad: bigint;
  /** The health factor (WAD) the deleverage must restore (the executor reverts below it). */
  targetWad: bigint;
  /** Weighted liquidation threshold of the position in bps (getUserAccountData). */
  liquidationThresholdBps: bigint;
  /** FLASHLOAN_PREMIUM_TOTAL in bps. */
  premiumBps: bigint;
  slippageBps: number;
  /**
   * The vault repays what the position needs at the time of the poke (`repayNeeded`), capped by the committed `maxRepay`. The cap is sized for a
   * poke that finds the health factor this low, so a market gap between the rule's level and the poke is still inside it (default 1.02: just
   * above liquidation). A deleverage that would need more than the cap fails and the vault exits instead.
   */
  worstCaseHfWad?: bigint;
  /** Extra room on the cap on top of the need at `worstCaseHfWad`, in bps. Default 1000. */
  marginBps?: number;
}

export interface DeleverageSizing {
  /** The cap to commit as `maxRepay` (debt base units). May exceed the debt: the vault repays min(need, cap, debt). */
  maxRepay: bigint;
  /** Fraction of the debt that must be repaid at the worst case, WAD (above 1e18 means the whole debt). */
  neededFractionWad: bigint;
  /** The health factor the cap was sized for, WAD. */
  assumedTriggerWad: bigint;
}

/**
 * Cap for the committed `maxRepay`, from a position-wide approximation: repaying r (debt) sells collateral worth c*r where
 * c = (1 + premium) / (1 - slippage), so with C*LT = HF0*D the health factor after is (HF0*D - c*LT*r) / (D - r) and needs to be at least
 * the target T: r >= D * (T - HF0) / (T - c*LT), evaluated at the worst health factor a poke may find (`worstCaseHfWad`, never above the
 * rule's level). Throws when the target is unreachable (T <= c*LT: a sale at the slippage bound costs more collateral than the debt it
 * repays frees) or not above the level the rule fires at.
 */
export function sizeDeleverage(input: SizeDeleverageInput): DeleverageSizing {
  const margin = BigInt(input.marginBps ?? 1_000);
  if (input.debtUnits <= 0n) throw new DeleverageSizingError("the vault has no debt to deleverage");
  if (input.targetWad < WAD) throw new DeleverageSizingError("the target health factor must be at least 1.0");
  if (input.targetWad <= input.triggerLevelWad) throw new DeleverageSizingError("the target health factor must be above the level the rule fires at");
  if (input.liquidationThresholdBps <= 0n || input.liquidationThresholdBps > BPS) throw new DeleverageSizingError("the liquidation threshold is out of range");
  const worst = input.worstCaseHfWad ?? 102n * 10n ** 16n;
  const hf0 = worst < input.triggerLevelWad ? worst : (input.triggerLevelWad * 97n) / 100n;
  // c * LT in WAD: ((1e4 + premium) / (1e4 - slippage)) * (threshold / 1e4)
  const cLt = ((BPS + input.premiumBps) * input.liquidationThresholdBps * WAD) / ((BPS - BigInt(input.slippageBps)) * BPS);
  if (input.targetWad <= cLt) throw new DeleverageSizingError("the target health factor is out of reach: selling collateral at the slippage bound frees less than it costs");
  const fraction = ceilDiv((input.targetWad - hf0) * WAD, input.targetWad - cLt);
  const exact = ceilDiv(input.debtUnits * fraction, WAD);
  const maxRepay = ceilDiv(exact * (BPS + margin), BPS);
  return { maxRepay: maxRepay > 0n ? maxRepay : 1n, neededFractionWad: fraction, assumedTriggerWad: hf0 };
}

export interface PlanDeleverageRequest {
  /** The TakeVault that owns the Bonzo position. */
  vault: Address;
  /** Catalog keys or reserve addresses, as `findReserve` takes them ("USDC", "HBAR" for WHBAR). */
  debtAsset: string;
  collateralAsset: string;
  /** The health factor the rule fires below (a plain number, e.g. 1.25). */
  triggerLevel: number;
  /** The health factor to restore (e.g. 1.5). */
  targetHealthFactor: number;
  /** The sale's allowed slippage against the Chainlink price. Default 300 (SaucerSwap pools are shallow). */
  slippageBps?: number;
  via?: Address;
  worstCaseHfWad?: bigint;
  marginBps?: number;
}

export interface PlannedDeleverageRoute {
  route: VaultDeleverageRoute;
  sizing: DeleverageSizing;
  debtUnits: bigint;
  healthFactor: number | null;
  premiumBps: bigint;
}

const wad = (n: number): bigint => BigInt(Math.round(n * 1e9)) * 10n ** 9n;

/** Reads the vault's Bonzo position and builds the route to commit (`setDeleverageRoute`). Read-only. */
export async function planDeleverageRoute(deps: FlashDeps, request: PlanDeleverageRequest): Promise<PlannedDeleverageRoute> {
  const market = await readBonzoMarket(deps);
  const debt = findReserve(market, request.debtAsset);
  const collateral = findReserve(market, request.collateralAsset);
  if (!debt) throw new DeleverageSizingError(`no Bonzo reserve for ${request.debtAsset}`);
  if (!collateral) throw new DeleverageSizingError(`no Bonzo reserve for ${request.collateralAsset}`);
  const vault = getAddress(request.vault);
  const [account, debtUnits] = await Promise.all([readUserAccountData(deps, vault), readTokenBalance(deps, debt.variableDebtToken, vault)]);
  const slippageBps = request.slippageBps ?? 300;
  const sizing = sizeDeleverage({
    debtUnits,
    triggerLevelWad: wad(request.triggerLevel),
    targetWad: wad(request.targetHealthFactor),
    liquidationThresholdBps: account.liquidationThresholdBps,
    premiumBps: market.premiumBps,
    slippageBps,
    ...(request.worstCaseHfWad !== undefined ? { worstCaseHfWad: request.worstCaseHfWad } : {}),
    ...(request.marginBps !== undefined ? { marginBps: request.marginBps } : {}),
  });
  return {
    route: {
      debtAsset: debt.address,
      collateralAsset: collateral.address,
      maxRepay: sizing.maxRepay,
      targetHealthFactor: wad(request.targetHealthFactor),
      maxSlippageBps: slippageBps,
      via: request.via ?? "0x0000000000000000000000000000000000000000",
    },
    sizing,
    debtUnits,
    healthFactor: account.healthFactor >= MAX_UINT256 / 2n ? null : wadToDecimal(account.healthFactor),
    premiumBps: market.premiumBps,
  };
}

// ---------------------------------------------------------------------------------------------
// What a poke did, and its FLASH_EXECUTED record
// ---------------------------------------------------------------------------------------------

export type DeleverageOutcome =
  | { kind: "deleveraged"; repaid: bigint; collateralSold: bigint; minOut: bigint; caller: Address }
  /** The flash deleverage reverted (`reason` = the first four bytes of its revert data) and the vault exited the take through its committed routes. */
  | { kind: "fallback_exit"; reason: Hex };

/** Reads the vault's `Deleveraged` / `DeleverageFailed` events for a take since `fromBlock`. Undefined when neither was emitted. */
export async function readDeleverageOutcome(
  rpc: Pick<HederaPublicClient, "getContractEvents">,
  vault: Address,
  takeId: Hex,
  fromBlock: bigint,
): Promise<DeleverageOutcome | undefined> {
  const common = { address: getAddress(vault), abi: takeVaultAbi, args: { takeId }, fromBlock } as const;
  const done = await rpc.getContractEvents({ ...common, eventName: "Deleveraged" });
  const last = done[done.length - 1];
  if (last) {
    const a = last.args as { repaid: bigint; collateralSold: bigint; minOut: bigint; caller: Address };
    return { kind: "deleveraged", repaid: a.repaid, collateralSold: a.collateralSold, minOut: a.minOut, caller: getAddress(a.caller) };
  }
  const failed = await rpc.getContractEvents({ ...common, eventName: "DeleverageFailed" });
  const f = failed[failed.length - 1];
  return f ? { kind: "fallback_exit", reason: (f.args as { reason: Hex }).reason } : undefined;
}

export interface DeleverageRecord {
  takeId: string;
  vault: Address;
  module?: Address;
  outcome: DeleverageOutcome;
  /** The vault's health factor before and after, as plain numbers (null = no debt). */
  hfBefore?: number | null;
  hfAfter?: number | null;
  txId?: string;
  dryRun: boolean;
}

/**
 * FLASH_EXECUTED for a deleverage the vault ran on a rule module's poke, with the take id. The same envelope type the operator-side
 * strategies publish (execute.ts); `strategy: "deleverage"` and `trigger: "ruleModule"` tell them apart.
 */
export function deleverageEnvelope(record: DeleverageRecord) {
  const parsed = TakeIdSchema.safeParse(record.takeId);
  const flash: JsonObject =
    record.outcome.kind === "deleveraged"
      ? { repaid: record.outcome.repaid.toString(), collateralSold: record.outcome.collateralSold.toString(), minOut: record.outcome.minOut.toString(), fallbackExit: false }
      : { fallbackExit: true, failure: record.outcome.reason };
  const body: JsonObject = {
    strategy: "deleverage",
    trigger: "ruleModule",
    vault: record.vault,
    ...(record.module ? { module: record.module } : {}),
    ...flash,
    hfBefore: record.hfBefore ?? null,
    hfAfter: record.hfAfter ?? null,
    dryRun: record.dryRun,
  };
  return buildEnvelope({ type: "FLASH_EXECUTED", takeId: parsed.success ? parsed.data : undefined, refs: record.txId ? { txs: [record.txId] } : undefined, body });
}

/** Publishes `deleverageEnvelope`; a publish failure never fails the poke. */
export async function publishDeleverageExecuted(hcs: Pick<HcsPublisher, "publish"> | undefined, record: DeleverageRecord, warn?: (msg: string, data?: Record<string, unknown>) => void): Promise<boolean> {
  if (!hcs) return false;
  try {
    await hcs.publish(deleverageEnvelope(record));
    return true;
  } catch (err) {
    warn?.("FLASH_EXECUTED (deleverage) publish failed", { takeId: record.takeId, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}
