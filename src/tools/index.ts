// Custom Hedera Agent Kit tools (PROPOSAL 6.5/6.6), exposed as one HAK plugin. Every tool is a BaseTool, so the policy hooks of
// src/policy apply to all of them; calldata comes from VenueAdapter, execution from ExecutorPort.
import type { Context, Plugin, Tool } from "@hashgraph/hedera-agent-kit";
import { TOOL_NAMES, toolAvailable, toolsForPhase } from "../router/index.js";
import type { Network, ToolPhase } from "../shared/schemas.js";
import { ACTION_SPECS, VenueActionTool, createActionTools } from "./action-tools.js";
import { BridgeStatusTool, CatalogSearchTool, GetLiquidityTool, GetPriceTool, GetQuoteTool, SimulateTxTool, searchAssets } from "./query-tools.js";
import { FlashStrategyTool, VaultExitTool, VaultTrimTool } from "./special-tools.js";
import type { ToolDeps } from "./types.js";
import { isBridgeAdapter } from "../venues/bridges/index.js";
import { ListMacrosTool, RunMacroTool } from "./macro-tools.js";
import { PolymarketCancelOrderTool, PolymarketMoveOrderTool, PolymarketOrdersTool, PolymarketSearchTool } from "./polymarket-tools.js";

export { PolymarketCancelOrderTool, PolymarketMoveOrderTool, PolymarketOrdersTool, PolymarketSearchTool, type PolymarketToolPort } from "./polymarket-tools.js";
export type { ToolDeps, FlashPort, MacroPort } from "./types.js";
export { ListMacrosTool, RunMacroTool } from "./macro-tools.js";
export { VenueActionTool, ACTION_SPECS, createActionTools } from "./action-tools.js";
export { BridgeStatusTool, CatalogSearchTool, GetLiquidityTool, GetPriceTool, GetQuoteTool, SimulateTxTool, searchAssets } from "./query-tools.js";
export { FlashStrategyTool, VaultExitTool, VaultTrimTool } from "./special-tools.js";
export { ToolInputError, pickAdapter } from "./common.js";
export { createBonzoAdapter, type BonzoAdapterDeps } from "./bonzo.js";

/** All custom tools that make sense for the deps (adapters present, network supports the venue). */
export function createTools(deps: ToolDeps): Tool[] {
  const tools: (Tool & { method: string })[] = [
    new CatalogSearchTool(deps),
    new GetQuoteTool(deps),
    new GetPriceTool(deps),
    new GetLiquidityTool(deps),
    new SimulateTxTool(deps),
    ...createActionTools(deps),
    new BridgeStatusTool(deps),
    new VaultExitTool(deps),
    new VaultTrimTool(deps),
    new FlashStrategyTool(deps),
    new ListMacrosTool(deps),
    new RunMacroTool(deps),
      new PolymarketSearchTool(deps),
    new PolymarketOrdersTool(deps),
    new PolymarketMoveOrderTool(deps),
    new PolymarketCancelOrderTool(deps),
  ];
  return tools.filter((t) => {
    if (!toolAvailable(t.method, deps.network)) return false;
    if (t.method === TOOL_NAMES.getPrice && !deps.prices) return false;
    if (t.method === TOOL_NAMES.simulateTx && !deps.mirror) return false;
    if (t.method === TOOL_NAMES.flashStrategy && !deps.flash) return false;
    if (t.method === TOOL_NAMES.bridgeStatus && !deps.venues.some(isBridgeAdapter)) return false;
    if (t.method === TOOL_NAMES.vaultTrim && !deps.executor.trimTake) return false;
    if ((t.method === TOOL_NAMES.listMacros || t.method === TOOL_NAMES.runMacro) && !deps.macros) return false;
    if ([TOOL_NAMES.polymarketSearch, TOOL_NAMES.polymarketOrders, TOOL_NAMES.polymarketMoveOrder, TOOL_NAMES.polymarketCancelOrder].includes(t.method as never) && !deps.polymarket) return false;
    if (t instanceof VenueActionTool) {
      const spec = ACTION_SPECS.find((s) => s.method === t.method);
      return !!spec && spec.venues.some((v) => deps.venues.some((a) => a.id === v && a.networks.includes(deps.network) && a.actions.includes(spec.action)));
    }
    return true;
  });
}

/** The HAK plugin to put in `Configuration.plugins` (with `createHakHooks(engine)` in `Context.hooks`). */
export function createLivingTakesPlugin(deps: ToolDeps): Plugin {
  return {
    name: "living-takes",
    version: "1.0.0",
    description: "Venue, vault and read-only tools for Living Takes (policy-gated BaseTool implementations).",
    tools: (_context: Context) => createTools(deps),
  };
}

/** Tool names the LLM may call in `phase` on `network`: the router table intersected with the tools that exist for these deps. */
export function toolsForPhaseOf(deps: ToolDeps, phase: ToolPhase, network: Network = deps.network): Tool[] {
  const allowed = new Set(toolsForPhase(phase, network).map((t) => t.name));
  return createTools(deps).filter((t) => allowed.has(t.method));
}
