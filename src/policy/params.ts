// Profile -> policy parameters (PROPOSAL 6.5 "Profile -> policy compilation"). Pure and deterministic.
import { venuesOn } from "../config/networks.js";
import { hashJson } from "../lib/hash.js";
import { buildEnvelope } from "../hcs/envelope.js";
import {
  PolicyParamsSchema,
  type HcsEnvelope,
  type Network,
  type PolicyParams,
  type Profile,
  type ToolPhase,
  type VenueId,
} from "../shared/schemas.js";

export const ALL_TOOL_PHASES: readonly ToolPhase[] = ["intake", "plan", "execute", "monitor", "factory"];

/** Lowest risk dial that may use a venue (6.3: 0 spot, 1 + staking/LP, 2 + lending yield, 3 + borrowing). */
export const VENUE_MIN_DIAL: Record<VenueId, number> = {
  hedera_core: 0,
  vault: 0,
  saucerswap_v1: 0,
  saucerswap_v2: 0,
  sodax: 0,
  stader: 1,
  bonzo: 2,
  polymarket: 2,
  hliquity: 3,
  // Bridges move funds off Hedera: not for spot-only profiles (dial 0), where SODAX bridge-in covers funding.
  layerzero: 1,
  ccip: 1,
  axelar: 1,
};

/** Lowest risk dial that may run a venue action. Actions not listed (swap, bridge, exits) need no dial. */
export const ACTION_MIN_DIAL: Record<string, number> = {
  stake: 1,
  addLiquidity: 1,
  supply: 2,
  borrow: 3,
  flash: 3,
};

/** Actions that only reduce risk: exempt from spend caps and approval (never from allowlists or recipient checks). */
export const RISK_REDUCING_ACTIONS: ReadonlySet<string> = new Set([
  "unwind",
  "exit",
  "trim",
  "unstake",
  "withdraw",
  "repay",
  "removeLiquidity",
  "cancel",
]);

/** Hard profile rules -> policy parameters (and the vault limits that mirror them). The `hash` is published as POLICY_SET. */
export function compileProfileToPolicy(profile: Profile, network: Network): PolicyParams {
  const allowedVenues = venuesOn(network).filter((v) => VENUE_MIN_DIAL[v] <= profile.riskDial);
  const body = {
    allowedPhases: [...ALL_TOOL_PHASES],
    maxLeverage: profile.maxLeverage,
    bannedAssets: [...new Set(profile.bannedAssets.map((a) => a.toUpperCase()))].sort(),
    perTxUsd: profile.caps.perTxUsd,
    perDayUsd: profile.caps.perDayUsd,
    perTakeUsd: profile.caps.perTakeUsd,
    maxSlippageBps: profile.caps.maxSlippageBps,
    autonomyThresholdUsd: profile.autonomyThresholdUsd,
    allowedVenues: [...allowedVenues].sort(),
  };
  return PolicyParamsSchema.parse({ ...body, hash: hashJson(body) });
}

/** POLICY_SET envelope for a compiled policy: anyone can recompute `hashes.policy` from the body. */
export function buildPolicySetEnvelope(params: PolicyParams, profile: Profile, network: Network, takeId?: string): HcsEnvelope {
  const { hash, ...body } = params;
  return buildEnvelope({
    type: "POLICY_SET",
    takeId,
    hashes: { policy: hash as `sha256:${string}` },
    body: { kind: "policy", network, profileVersion: profile.version, userId: profile.userId, params: body },
  });
}
