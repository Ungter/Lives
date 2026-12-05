// Hedera Agent Kit v4 toolkit for the LLM-facing phases: our policy hooks in Context.hooks, our BaseTool plugin in Configuration.plugins.
// Every tool the model can call passes the four policy stages; execution always goes through the ExecutorPort.
import { AgentMode, type Configuration } from "@hashgraph/hedera-agent-kit";
import { HederaAIToolkit } from "@hashgraph/hedera-agent-kit-ai-sdk";
import { searchCatalog } from "../catalog/index.js";
import { createHederaClient } from "../lib/hedera.js";
import { operatorFor } from "../config/env.js";
import { createHakHooks } from "../policy/index.js";
import { withBridgeAssets } from "../venues/bridges/index.js";
import type { ToolPhase } from "../shared/schemas.js";
import { createLivingTakesPlugin, type ToolDeps } from "../tools/index.js";
import type { Runtime } from "./runtime.js";
import { createMacroPort } from "../skills/index.js";
import { buildSkills } from "./skills.js";

export interface ToolkitOptions {
  /** Current phase of the conversation (router table, PROPOSAL 6.6). Mutating tools fail closed while it is undefined. */
  getPhase: () => ToolPhase | undefined;
  getTakeId?: () => string | undefined;
}

/** ToolDeps over the runtime: executor, adapters, prices, mirror, flash, catalog search. */
export function createToolDeps(rt: Runtime, options: Pick<ToolkitOptions, "getTakeId"> = {}): ToolDeps {
  if (!rt.account) throw new Error(`no operator account configured for ${rt.network}: set HEDERA_${rt.network.toUpperCase()}_OPERATOR_ID and _KEY`);
  return {
    network: rt.network,
    venues: rt.venues,
    executor: rt.executor,
    account: rt.account,
    // Bridge-only tokens (USDT0, FRNT, ...) must resolve for the bridge tools' USD valuation; the planner and search keep the plain catalog.
    catalog: withBridgeAssets(rt.catalog),
    searchCatalog: (query, limit) => searchCatalog(rt.network, query, limit),
    prices: rt.prices,
    mirror: rt.mirror,
    ...(rt.flash ? { flash: rt.flash } : {}),
    macros: createMacroPort(buildSkills(rt), rt.userId),
    ...(rt.polymarket.toolPort ? { polymarket: rt.polymarket.toolPort } : {}),
    ...(options.getTakeId ? { getTakeId: options.getTakeId } : {}),
  };
}

/** The `Configuration` for HederaAIToolkit. Autonomous mode: HAK core tools would execute, so only our plugin's tools are listed. */
export function toolkitConfiguration(rt: Runtime, options: ToolkitOptions): Configuration {
  const operator = operatorFor(rt.env, rt.network);
  return {
    // Only the Living Takes plugin: raw core tools (transfer_hbar, ...) are not exposed to the model.
    tools: [],
    plugins: [createLivingTakesPlugin(createToolDeps(rt, options))],
    context: {
      mode: AgentMode.AUTONOMOUS,
      ...(operator ? { accountId: operator.accountId } : {}),
      hooks: createHakHooks(rt.policy, { network: rt.network, getPhase: options.getPhase, getTakeId: options.getTakeId, liveTx: rt.env.LIVE_TX }),
    },
  };
}

/** AI SDK toolkit (`.getTools()` goes straight into `generateText({ tools })`). Needs the operator key for the SDK client. */
export function createAgentToolkit(rt: Runtime, options: ToolkitOptions): HederaAIToolkit {
  const { client } = createHederaClient(rt.env, rt.network);
  return new HederaAIToolkit({ client, configuration: toolkitConfiguration(rt, options) });
}
