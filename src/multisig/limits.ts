// Profile caps -> vault limits (N8, PROPOSAL 6.5 "hard rules mirrored to policies and vault"). Pure: the USD caps of the compiled policy
// become per-token `setLimits` owner actions. Who sends them is decided by the service: a direct owner call, or a scheduled
// transaction the threshold owner signs.
import { zeroAddress } from "viem";
import type { PolicyParams } from "../shared/schemas.js";
import type { OwnerAction } from "./actions.js";

export interface LimitToken {
  /** Catalog id, for labels. */
  id: string;
  /** EVM address of the token; `address(0)` is native HBAR (tinybars, 8 decimals). */
  address: string;
  decimals: number;
  /** USD price of one whole token. */
  priceUsd: number;
}

export const NATIVE_TOKEN = zeroAddress;

/** USD -> base units, floored (never a limit above the USD cap). Throws on a non-positive price. */
export function usdToBaseUnits(usd: number, priceUsd: number, decimals: number): bigint {
  if (!(priceUsd > 0) || !Number.isFinite(priceUsd)) throw new RangeError(`bad price ${priceUsd}`);
  if (!(usd > 0)) return 0n;
  // Work in micro-USD integers so 10^decimals never goes through a float.
  const microUsd = BigInt(Math.floor(usd * 1e6));
  const microPrice = BigInt(Math.max(1, Math.round(priceUsd * 1e6)));
  return (microUsd * 10n ** BigInt(decimals)) / microPrice;
}

export interface LimitPlan {
  actions: Extract<OwnerAction, { kind: "setLimits" }>[];
  /** Tokens left out (no usable price). */
  skipped: { id: string; reason: string }[];
}

/**
 * One `setLimits(token, perTx, perDay)` per priced token: perTx = caps.perTxUsd, perDay = caps.perDayUsd in token units. perTx never
 * exceeds perDay (the vault reverts LimitsInverted otherwise).
 */
export function vaultLimitActions(params: Pick<PolicyParams, "perTxUsd" | "perDayUsd">, tokens: readonly LimitToken[]): LimitPlan {
  const actions: LimitPlan["actions"] = [];
  const skipped: LimitPlan["skipped"] = [];
  for (const t of tokens) {
    if (!(t.priceUsd > 0) || !Number.isFinite(t.priceUsd)) {
      skipped.push({ id: t.id, reason: "no USD price" });
      continue;
    }
    const perDay = usdToBaseUnits(params.perDayUsd, t.priceUsd, t.decimals);
    const perTx = usdToBaseUnits(params.perTxUsd, t.priceUsd, t.decimals);
    actions.push({ kind: "setLimits", token: t.address, perTx: (perTx > perDay ? perDay : perTx).toString(), perDay: perDay.toString() });
  }
  return { actions, skipped };
}
