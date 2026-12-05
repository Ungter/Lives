// Env -> Polymarket configuration. The "base" is what the policy engine needs at construction time (rules, eligibility gate, ledger reader);
// the full service (src/services/polymarket.ts) is built from it later, so both share one eligibility cache and one store.
import type { Env } from "../config/env.js";
import type { Queryable } from "../db/client.js";
import type { Network } from "../shared/schemas.js";
import { checkGeoblock, createEligibilityGate, type EligibilityGate } from "./eligibility.js";
import type { FloatConfig } from "./float.js";
import type { PolymarketPolicyConfig } from "./policy.js";
import type { PolymarketConfig } from "./service.js";
import { createPgPolyStore } from "./store.js";
import type { PolyStore } from "./types.js";

export interface PolymarketBase {
  /** POLYMARKET_ENABLED on mainnet. Everything below is off (and denied by the policy) when false. */
  enabled: boolean;
  /** Orders are really sent: LIVE_TX=1, enabled, a Session Key and a Deposit Wallet. */
  live: boolean;
  store: PolyStore;
  gate: EligibilityGate;
  policy: PolymarketPolicyConfig;
}

export function polymarketBaseFromEnv(env: Env, network: Network, db: Queryable, options: { store?: PolyStore; gate?: EligibilityGate } = {}): PolymarketBase {
  const enabled = env.POLYMARKET_ENABLED && network === "mainnet";
  const live = enabled && env.LIVE_TX && Boolean(env.POLYMARKET_SESSION_KEY && env.POLYMARKET_DEPOSIT_WALLET);
  const store = options.store ?? createPgPolyStore(db);
  const gate = options.gate ?? createEligibilityGate({ enabled, check: () => checkGeoblock({ url: env.POLYMARKET_GEOBLOCK_URL }) });
  return {
    enabled,
    live,
    store,
    gate,
    policy: {
      enabled,
      takeBudgetUsd: env.POLY_TAKE_BUDGET_USD,
      dailyBudgetUsd: env.POLY_DAILY_BUDGET_USD,
      floatCeilingUsd: env.POLY_FLOAT_CEILING_USD,
      minEdge: env.POLY_MIN_EDGE,
      kellyK: env.POLY_KELLY_K,
      eligible: () => gate.eligible(),
      settledFloatUsd: () => store.settledUsd(!live),
    },
  };
}

export function polymarketServiceConfig(env: Env, base: Pick<PolymarketBase, "enabled" | "live">): PolymarketConfig {
  return {
    enabled: base.enabled,
    live: base.live,
    filters: { minLiquidityUsd: env.POLY_MIN_LIQUIDITY_USD, maxSpread: env.POLY_MAX_SPREAD, minDays: env.POLY_MIN_DAYS, maxDays: env.POLY_MAX_DAYS },
    minEdge: env.POLY_MIN_EDGE,
    kellyK: env.POLY_KELLY_K,
    feeRate: env.POLY_FEE_RATE,
    takeBudgetUsd: env.POLY_TAKE_BUDGET_USD,
    dailyBudgetUsd: env.POLY_DAILY_BUDGET_USD,
    floatCeilingUsd: env.POLY_FLOAT_CEILING_USD,
    placement: "at",
    alignWithThesis: true,
  };
}

export function floatConfigFromEnv(env: Env): FloatConfig {
  return { floorUsd: env.POLY_FLOAT_FLOOR_USD, ceilingUsd: env.POLY_FLOAT_CEILING_USD, minTransferUsd: env.POLY_MIN_TRANSFER_USD };
}
