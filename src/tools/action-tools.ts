// Venue action tools (swap, stake/unstake, SODAX intents, Bonzo lending, liquidity) on the HAK BaseTool pipeline.
// normalizeParams: validate, resolve the venue adapter, value the action in USD (the model never supplies a USD value).
// coreAction: quote + VenueAdapter.buildTx -> a single-step plan carrying the exact tx the policy hooks inspect (postCore).
// secondaryAction: ExecutorPort.executePlan runs it (simulation, idempotency, saga). The model never picks addresses or dry-run.
import { BaseTransactionTool, isReturnBytesMode, type Context } from "@hashgraph/hedera-agent-kit";
import { z } from "zod";
import { idempotencyKey } from "../shared/ids.js";
import {
  AmountSchema,
  AssetIdSchema,
  TakeIdSchema,
  VenueIdSchema,
  type PlanStep,
  type Quote,
  type TxRequest,
  type VenueId,
} from "../shared/schemas.js";
import { outputFromReport, pickAdapter, requireTakeId, stepIdFor, usdOf, ToolInputError, TOOL_NAMES, type ToolOutput } from "./common.js";
import type { ToolDeps } from "./types.js";

export const ActionParamsSchema = z.object({
  takeId: TakeIdSchema.optional().describe("bytes32 take ID; defaults to the active take"),
  venue: VenueIdSchema.optional().describe("only needed where several venues offer the action (e.g. saucerswap_v1 or saucerswap_v2)"),
  assetIn: AssetIdSchema.describe("catalog asset key that is spent (or supplied, staked, repaid)"),
  assetOut: AssetIdSchema.optional().describe("catalog asset key that is received"),
  amountIn: AmountSchema.describe("amount of assetIn in base units (integer string)"),
  slippageBps: z.number().int().min(0).max(10_000).optional(),
  dstChain: z.string().min(1).max(32).optional().describe("destination chain key for a bridge (ethereum, base, ...); the recipient is always our own address"),
  requestId: z.string().max(64).optional().describe("pass a new value to deliberately repeat an identical action"),
});
export type ActionParams = z.infer<typeof ActionParamsSchema>;

export interface NormalisedAction {
  takeId: string;
  venue: VenueId;
  action: string;
  assetIn: string;
  assetOut?: string;
  amountIn: string;
  slippageBps: number;
  /** Bridge tools: destination chain key. */
  dstChain?: string;
  /** Computed here from the oracle; undefined when no fresh price exists (the policy then refuses). */
  usdValue?: number;
  requestId?: string;
}

export interface ActionSpec {
  method: string;
  name: string;
  description: string;
  action: string;
  /** Venues in order of preference. */
  venues: readonly VenueId[];
}

export interface CoreActionResult extends ToolOutput {
  tx?: TxRequest;
  quote: Quote;
  step: PlanStep;
  plan: { version: 1; takeId: string; network: ToolDeps["network"]; notionalUsd: number; steps: PlanStep[] };
}

export class VenueActionTool extends BaseTransactionTool {
  method: string;
  name: string;
  description: string;
  parameters = ActionParamsSchema;

  constructor(
    private readonly spec: ActionSpec,
    private readonly deps: ToolDeps,
  ) {
    super();
    this.method = spec.method;
    this.name = spec.name;
    this.description = spec.description;
  }

  async normalizeParams(params: ActionParams): Promise<NormalisedAction> {
    const parsed = ActionParamsSchema.parse(params);
    const adapter = pickAdapter(this.deps, this.spec.venues, this.spec.action, parsed.venue);
    if (BigInt(parsed.amountIn) === 0n) throw new ToolInputError("amountIn must be greater than zero");
    return {
      takeId: requireTakeId(this.deps, parsed.takeId),
      venue: adapter.id,
      action: this.spec.action,
      assetIn: parsed.assetIn,
      assetOut: parsed.assetOut,
      amountIn: parsed.amountIn,
      slippageBps: parsed.slippageBps ?? this.deps.defaultSlippageBps ?? 50,
      ...(parsed.dstChain ? { dstChain: parsed.dstChain } : {}),
      usdValue: await usdOf(this.deps, parsed.assetIn, parsed.amountIn),
      requestId: parsed.requestId,
    };
  }

  async coreAction(n: NormalisedAction): Promise<CoreActionResult> {
    const adapter = pickAdapter(this.deps, [n.venue], n.action, n.venue);
    const quote = await adapter.quote({
      network: this.deps.network,
      action: n.action,
      assetIn: n.assetIn,
      assetOut: n.assetOut,
      amountIn: n.amountIn,
      slippageBps: n.slippageBps,
      ...(n.dstChain ? { params: { dstChain: n.dstChain } } : {}),
    });
    let tx: TxRequest | undefined;
    if (adapter.executionKind === "evm") {
      tx = await adapter.buildTx({ network: this.deps.network, action: n.action, account: this.deps.account as `0x${string}`, quote, ...(n.dstChain ? { params: { dstChain: n.dstChain } } : {}) });
    }
    const stepId = stepIdFor(this.method, { n: { ...n, usdValue: undefined, takeId: undefined }, takeId: n.takeId });
    const step: PlanStep = {
      id: stepId,
      kind: adapter.executionKind,
      venue: adapter.id,
      action: n.action,
      // The tx the hooks inspected is the tx that runs: the executor prefers params.tx over rebuilding.
      params: JSON.parse(JSON.stringify({ assetIn: n.assetIn, assetOut: n.assetOut, amountIn: n.amountIn, slippageBps: n.slippageBps, quote, tx })),
      dependsOn: [],
      preconditions: [],
      compensation: { action: "none", description: "single action; nothing to compensate", params: {} },
      requiresSimulation: true,
      idempotencyKey: idempotencyKey(n.takeId, stepId),
      usdValue: n.usdValue,
    };
    return {
      raw: { quote, tx: tx ?? null, venue: adapter.id, action: n.action },
      humanMessage: `Prepared ${n.action} on ${adapter.id}: ${n.amountIn} ${n.assetIn}${n.assetOut ? ` -> at least ${quote.minAmountOut} ${n.assetOut}` : ""}.`,
      tx,
      quote,
      step,
      plan: { version: 1, takeId: n.takeId, network: this.deps.network, notionalUsd: n.usdValue ?? 0, steps: [step] },
    };
  }

  override async shouldSecondaryAction(_core: unknown, context: Context): Promise<boolean> {
    // In RETURN_BYTES modes the caller signs: hand back the prepared transaction instead of executing.
    return !isReturnBytesMode(context.mode);
  }

  override async secondaryAction(core: CoreActionResult): Promise<ToolOutput> {
    const report = await this.deps.executor.executePlan(core.plan.takeId, core.plan);
    const step = report.steps.find((s) => s.stepId === core.step.id) ?? report.steps[0];
    return outputFromReport(report, step, `${core.step.action} on ${core.step.venue}`);
  }
}

const SWAP_VENUES = ["saucerswap_v2", "saucerswap_v1"] as const;

/** Custom action tools, in router-table order. Availability per network is applied by the plugin. */
export const ACTION_SPECS: readonly ActionSpec[] = [
  { method: TOOL_NAMES.saucerswapSwap, name: "SaucerSwap swap", description: "Swap one catalog asset for another on SaucerSwap (V1 or V2). Amounts in base units. Subject to the profile's caps, slippage and allowlists.", action: "swap", venues: SWAP_VENUES },
  { method: TOOL_NAMES.saucerswapAddLiquidity, name: "SaucerSwap add liquidity", description: "Add liquidity to a SaucerSwap pool.", action: "addLiquidity", venues: SWAP_VENUES },
  { method: TOOL_NAMES.saucerswapRemoveLiquidity, name: "SaucerSwap remove liquidity", description: "Remove liquidity from a SaucerSwap pool (risk-reducing).", action: "removeLiquidity", venues: SWAP_VENUES },
  { method: TOOL_NAMES.staderStake, name: "Stader stake", description: "Stake HBAR for HBARX with Stader.", action: "stake", venues: ["stader"] },
  { method: TOOL_NAMES.staderUnstake, name: "Stader unstake", description: "Unstake HBARX with Stader (risk-reducing).", action: "unstake", venues: ["stader"] },
  { method: TOOL_NAMES.sodaxSwapIntent, name: "SODAX swap intent", description: "Submit a SODAX swap intent (settles asynchronously, never atomic with Hedera steps).", action: "swap", venues: ["sodax"] },
  { method: TOOL_NAMES.sodaxBridgeIntent, name: "SODAX bridge intent", description: "Submit a SODAX bridge intent (settles asynchronously).", action: "bridge", venues: ["sodax"] },
  { method: TOOL_NAMES.layerzeroBridge, name: "LayerZero bridge", description: "Bridge a token out of Hedera with LayerZero (OFT, e.g. USDT0) to our own address on dstChain. Asynchronous; track it with bridge_status_tool.", action: "bridge", venues: ["layerzero"] },
  { method: TOOL_NAMES.ccipBridge, name: "CCIP bridge", description: "Bridge a token out of Hedera with Chainlink CCIP to our own address on dstChain. Asynchronous; track it with bridge_status_tool.", action: "bridge", venues: ["ccip"] },
  { method: TOOL_NAMES.axelarBridge, name: "Axelar bridge", description: "Bridge a token out of Hedera with Axelar ITS (SAUCE, HBARX, ...) to our own address on dstChain. Asynchronous; track it with bridge_status_tool.", action: "bridge", venues: ["axelar"] },
  { method: TOOL_NAMES.bonzoSupply, name: "Bonzo supply", description: "Supply an asset to Bonzo Lend.", action: "supply", venues: ["bonzo"] },
  { method: TOOL_NAMES.bonzoWithdraw, name: "Bonzo withdraw", description: "Withdraw a supplied asset from Bonzo Lend (risk-reducing).", action: "withdraw", venues: ["bonzo"] },
  { method: TOOL_NAMES.bonzoBorrow, name: "Bonzo borrow", description: "Borrow an asset from Bonzo Lend. Needs risk dial 3.", action: "borrow", venues: ["bonzo"] },
  { method: TOOL_NAMES.bonzoRepay, name: "Bonzo repay", description: "Repay a Bonzo Lend debt (risk-reducing).", action: "repay", venues: ["bonzo"] },
];

export function createActionTools(deps: ToolDeps): VenueActionTool[] {
  return ACTION_SPECS.map((spec) => new VenueActionTool(spec, deps));
}
