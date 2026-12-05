// Tool router (PROPOSAL 6.6): which tools the LLM sees in each phase, filtered by the network capability matrix.
import { NetworkSchema, ToolPhaseSchema, type Network, type ToolDescriptor, type ToolPhase } from "../shared/schemas.js";
import { ALL_NETWORKS, ALL_PHASES, TOOL_NAMES, CORE_TOOL_NAMES, TOOL_TABLE, getToolDescriptor, looksReadOnly, venueOfTool } from "./table.js";

export { ALL_NETWORKS, ALL_PHASES, TOOL_NAMES, CORE_TOOL_NAMES, TOOL_TABLE, getToolDescriptor, looksReadOnly, venueOfTool };

/** Tools exposed to the LLM in `phase` on `network` (section 6.6 table; network filter from src/config/networks.ts). */
export function toolsForPhase(phase: ToolPhase, network: Network): ToolDescriptor[] {
  const p = ToolPhaseSchema.parse(phase);
  const n = NetworkSchema.parse(network);
  return TOOL_TABLE.filter((t) => t.phases.includes(p) && t.networks.includes(n)).map((t) => ({
    ...t,
    phases: [...t.phases],
    networks: [...t.networks],
  }));
}

export function toolNamesForPhase(phase: ToolPhase, network: Network): string[] {
  return toolsForPhase(phase, network).map((t) => t.name);
}

/** Phases in which a tool may run on `network` (empty for unknown tools or tools absent on the network). */
export function phasesForTool(name: string, network: Network): ToolPhase[] {
  const t = getToolDescriptor(name);
  return t && t.networks.includes(network) ? [...t.phases] : [];
}

/** Whether `name` is known to the router and exists on `network`. */
export function toolAvailable(name: string, network: Network): boolean {
  return phasesForTool(name, network).length > 0;
}

/** Router verdict used by the policy engine's pre-tool stage. */
export type ToolAccess =
  | { allowed: true; readOnly: boolean }
  | { allowed: false; reason: "unknown_tool" | "network_unavailable" | "wrong_phase"; readOnly: boolean };

export function checkToolAccess(name: string, network: Network, phase: ToolPhase | undefined): ToolAccess {
  const t = getToolDescriptor(name);
  if (!t) {
    // Unlisted HAK query tools stay usable outside the factory phase; anything else unknown is refused.
    if (looksReadOnly(name) && phase !== "factory") return { allowed: true, readOnly: true };
    return { allowed: false, reason: "unknown_tool", readOnly: false };
  }
  if (!t.networks.includes(network)) return { allowed: false, reason: "network_unavailable", readOnly: t.readOnly };
  if (phase === undefined) {
    // A missing phase is a wiring error: mutating tools fail closed, read-only ones are harmless.
    return t.readOnly ? { allowed: true, readOnly: true } : { allowed: false, reason: "wrong_phase", readOnly: false };
  }
  if (!t.phases.includes(phase)) return { allowed: false, reason: "wrong_phase", readOnly: t.readOnly };
  return { allowed: true, readOnly: t.readOnly };
}

/** Router tool name for a plan step's venue/action, so the executor can run the same policy checks as the HAK path. */
export function toolNameForStep(venue: string, action: string): string | undefined {
  const key = `${venue}:${action}`;
  const map: Record<string, string> = {
    "saucerswap_v1:swap": TOOL_NAMES.saucerswapSwap,
    "saucerswap_v2:swap": TOOL_NAMES.saucerswapSwap,
    "saucerswap_v1:addLiquidity": TOOL_NAMES.saucerswapAddLiquidity,
    "saucerswap_v2:addLiquidity": TOOL_NAMES.saucerswapAddLiquidity,
    "saucerswap_v1:removeLiquidity": TOOL_NAMES.saucerswapRemoveLiquidity,
    "saucerswap_v2:removeLiquidity": TOOL_NAMES.saucerswapRemoveLiquidity,
    "stader:stake": TOOL_NAMES.staderStake,
    "stader:unstake": TOOL_NAMES.staderUnstake,
    "sodax:swap": TOOL_NAMES.sodaxSwapIntent,
    "sodax:bridge": TOOL_NAMES.sodaxBridgeIntent,
    "layerzero:bridge": TOOL_NAMES.layerzeroBridge,
    "layerzero:bridgeIn": TOOL_NAMES.layerzeroBridge,
    "ccip:bridge": TOOL_NAMES.ccipBridge,
    "axelar:bridge": TOOL_NAMES.axelarBridge,
    "axelar:bridgeIn": TOOL_NAMES.axelarBridge,
    "polymarket:trade": TOOL_NAMES.polymarketTrade,
    "bonzo:supply": TOOL_NAMES.bonzoSupply,
    "bonzo:withdraw": TOOL_NAMES.bonzoWithdraw,
    "bonzo:borrow": TOOL_NAMES.bonzoBorrow,
    "bonzo:repay": TOOL_NAMES.bonzoRepay,
    "hedera_core:transfer": CORE_TOOL_NAMES.transferHbar,
    "hedera_core:associate": CORE_TOOL_NAMES.associateToken,
    "hedera_core:submitMessage": CORE_TOOL_NAMES.submitTopicMessage,
  };
  return map[key];
}
