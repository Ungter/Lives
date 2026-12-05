// Polymarket policy rules (PROPOSAL 6.5 "Polymarket per-take and daily budgets, float ceiling, minimum edge" and 6.3 dial 2).
// Pure: the policy engine (src/policy/engine.ts) feeds it the spend ledger and the profile. Fail closed: no config, a disabled feature,
// an unknown eligibility or a missing number all deny. Sells are close-only exits and are never blocked by budgets or eligibility.
import type { Network } from "../shared/schemas.js";
import { MAX_KELLY_K } from "./edge.js";

export interface PolymarketPolicyConfig {
  /** POLYMARKET_ENABLED. */
  enabled: boolean;
  takeBudgetUsd: number;
  dailyBudgetUsd: number;
  /** Largest float: an order plus what open orders already reserve may not exceed it. */
  floatCeilingUsd: number;
  minEdge: number;
  kellyK: number;
  /** Geoblock verdict for the account. Absent = not eligible. */
  eligible?: () => boolean | Promise<boolean>;
  /** Settled float in USD, when the engine can read it itself. Absent: the order's own `floatUsd` parameter is used. */
  settledFloatUsd?: () => Promise<number>;
}

export interface PolyRule {
  rule: string;
  message: string;
}

/** Feature gate shared by every Polymarket context (also the planner's dry evaluation): enabled, mainnet, risk dial 2+. */
export function polymarketGateRules(input: { cfg: PolymarketPolicyConfig | undefined; network: Network; riskDial: number }): PolyRule[] {
  const rules: PolyRule[] = [];
  if (input.network !== "mainnet") rules.push({ rule: "poly_network", message: "Polymarket legs run on mainnet only" });
  if (input.riskDial < 2) rules.push({ rule: "poly_risk_dial", message: `Polymarket legs need risk dial 2, profile has ${input.riskDial}` });
  if (!input.cfg || !input.cfg.enabled) rules.push({ rule: "poly_disabled", message: "Polymarket is not enabled (POLYMARKET_ENABLED=1 and an eligible account are required)" });
  return rules;
}

export interface PolyOrderParams {
  side: "buy" | "sell";
  price: number;
  size: number;
  /** Edge after fees (buys). */
  edge: number | undefined;
  kellyK: number | undefined;
  floatUsd: number | undefined;
  openExposureUsd: number;
  /** Cost of the order this one replaces (a move): released, so it is not counted twice against the budgets. */
  replacesUsd: number;
}

export function readOrderParams(params: Record<string, unknown> | undefined): PolyOrderParams | undefined {
  if (!params) return undefined;
  const n = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const side = params.side;
  const price = n(params.price);
  const size = n(params.size);
  if ((side !== "buy" && side !== "sell") || price === undefined || size === undefined) return undefined;
  return { side, price, size, edge: n(params.edge), kellyK: n(params.kellyK), floatUsd: n(params.floatUsd), openExposureUsd: n(params.openExposureUsd) ?? 0, replacesUsd: Math.max(0, n(params.replacesUsd) ?? 0) };
}

export async function polymarketOrderRules(input: {
  cfg: PolymarketPolicyConfig | undefined;
  network: Network;
  riskDial: number;
  params: Record<string, unknown> | undefined;
  usdValue: number | undefined;
  spend: { takeUsd: number; dayUsd: number };
}): Promise<PolyRule[]> {
  const { cfg } = input;
  const order = readOrderParams(input.params);
  if (!order) return [{ rule: "poly_params_invalid", message: "a Polymarket order needs side, price and size" }];
  const rules: PolyRule[] = [];
  if (input.network !== "mainnet") rules.push({ rule: "poly_network", message: "Polymarket legs run on mainnet only" });
  if (!(order.price > 0 && order.price < 1)) rules.push({ rule: "poly_price_invalid", message: `price ${order.price} is outside (0, 1)` });
  if (!(order.size > 0)) rules.push({ rule: "poly_size_invalid", message: "size must be positive" });
  if (order.side === "sell") return rules; // close-only: exits are never blocked by budgets, edge or eligibility

  rules.push(...polymarketGateRules({ cfg, network: "mainnet", riskDial: input.riskDial }).filter((r) => r.rule !== "poly_network"));
  if (!cfg) return rules;
  const eligible = cfg.eligible ? await cfg.eligible() : false;
  if (!eligible) rules.push({ rule: "poly_not_eligible", message: "the account did not pass the Polymarket geoblock check; new positions are not allowed" });

  const usd = input.usdValue;
  if (usd === undefined || !Number.isFinite(usd) || usd <= 0) {
    rules.push({ rule: "poly_usd_unavailable", message: "the USD value of this order is unknown; refusing" });
    return rules;
  }
  if (order.price * order.size > usd + 1e-6) rules.push({ rule: "poly_usd_mismatch", message: `price x size = $${(order.price * order.size).toFixed(4)} exceeds the declared $${usd.toFixed(4)}` });
  const minEdge = cfg.minEdge;
  if (order.edge === undefined) rules.push({ rule: "poly_edge_missing", message: "a buy needs the forecast edge" });
  else if (order.edge < minEdge) rules.push({ rule: "poly_min_edge", message: `edge ${order.edge.toFixed(4)} is below the minimum ${minEdge}` });
  const cap = Math.min(MAX_KELLY_K, cfg.kellyK);
  if (order.kellyK !== undefined && order.kellyK > cap + 1e-12) rules.push({ rule: "poly_kelly_cap", message: `Kelly fraction ${order.kellyK} exceeds ${cap}` });
  // A replacement (move) only adds what it costs beyond the order it replaces.
  const added = Math.max(0, usd - order.replacesUsd);
  if (input.spend.takeUsd + added > cfg.takeBudgetUsd + 1e-9) rules.push({ rule: "poly_take_budget", message: `$${added.toFixed(2)} would take this take's Polymarket spend to $${(input.spend.takeUsd + added).toFixed(2)}, over its budget of $${cfg.takeBudgetUsd}` });
  if (input.spend.dayUsd + added > cfg.dailyBudgetUsd + 1e-9) rules.push({ rule: "poly_daily_budget", message: `$${added.toFixed(2)} would take today's Polymarket spend to $${(input.spend.dayUsd + added).toFixed(2)}, over the daily budget of $${cfg.dailyBudgetUsd}` });
  if (usd + order.openExposureUsd > cfg.floatCeilingUsd + 1e-9) rules.push({ rule: "poly_float_ceiling", message: `$${usd.toFixed(2)} plus $${order.openExposureUsd.toFixed(2)} already committed exceeds the float ceiling of $${cfg.floatCeilingUsd}` });
  // Spendable = settled float minus what resting buy orders already lock (the order's own `floatUsd` is that figure when the engine cannot read the ledger).
  const settled = cfg.settledFloatUsd ? (await cfg.settledFloatUsd()) - order.openExposureUsd : order.floatUsd;
  if (settled === undefined || usd > settled + 1e-9) rules.push({ rule: "poly_float_unsettled", message: `$${usd.toFixed(2)} exceeds the settled float of $${(settled ?? 0).toFixed(2)}; pending transfers are never spent` });
  return rules;
}
