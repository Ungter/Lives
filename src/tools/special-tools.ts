// Vault exit/trim and flash-strategy passthrough tools.
import { BaseTransactionTool, isReturnBytesMode, type Context } from "@hashgraph/hedera-agent-kit";
import { z } from "zod";
import { FlashRequestSchema, TakeIdSchema, type ExecutionReport, type FlashPlan, type FlashRequest, type TxRequest } from "../shared/schemas.js";
import { ToolInputError, TOOL_NAMES, outputFromReport, requireTakeId, usdOf, type ToolOutput } from "./common.js";
import type { ToolDeps } from "./types.js";

const reportOutput = (report: ExecutionReport, label: string): ToolOutput => {
  const failed = report.steps.find((s) => s.status === "failed" || s.status === "submitted");
  if (!failed) {
    return {
      raw: { status: "SUCCESS", dryRun: report.dryRun, takeStatus: report.status, steps: report.steps.length, spendRecorded: true },
      humanMessage: `${label}: ${report.dryRun ? "simulated only (dry run)" : report.status}.`,
    };
  }
  return outputFromReport(report, failed, label);
};

const ExitParams = z.object({
  takeId: TakeIdSchema.optional(),
  reason: z.string().min(1).max(200).describe("why the take is being exited (published to the audit trail)"),
});

export class VaultExitTool extends BaseTransactionTool {
  method = TOOL_NAMES.vaultExit;
  name = "Exit take";
  description = "Exit a take: unwind every open leg through the exit route committed when the take opened. Risk-reducing; idempotent.";
  parameters = ExitParams;
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof ExitParams>) {
    const p = ExitParams.parse(params);
    return { takeId: requireTakeId(this.deps, p.takeId), reason: p.reason, venue: "vault" as const, action: "exit" };
  }
  // BaseTool hands secondaryAction only the core result, so the normalised params travel inside it.
  async coreAction(n: { takeId: string; reason: string }): Promise<ExitCore> {
    return { raw: { takeId: n.takeId }, humanMessage: `Exiting take ${n.takeId}.`, takeId: n.takeId, reason: n.reason };
  }
  override async shouldSecondaryAction(_core: unknown, context: Context): Promise<boolean> {
    return !isReturnBytesMode(context.mode);
  }
  override async secondaryAction(core: unknown): Promise<ToolOutput> {
    const c = core as ExitCore;
    return reportOutput(await this.deps.executor.exitTake(c.takeId, c.reason, "agent"), "Exit");
  }
}

interface ExitCore extends ToolOutput {
  takeId: string;
  reason: string;
}

const TrimParams = z.object({
  takeId: TakeIdSchema.optional(),
  pct: z.number().gt(0).max(100).describe("percentage of every open leg to unwind"),
  reason: z.string().min(1).max(200),
  requestId: z.string().min(1).max(64).describe("idempotency token: reuse it to retry the same trim safely"),
});

interface TrimCore extends ToolOutput {
  takeId: string;
  pct: number;
  reason: string;
  requestId: string;
}

export class VaultTrimTool extends BaseTransactionTool {
  method = TOOL_NAMES.vaultTrim;
  name = "Trim take";
  description = "Unwind a percentage of every open leg of a take through its committed exit routes. Risk-reducing; idempotent per requestId.";
  parameters = TrimParams;
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof TrimParams>) {
    const p = TrimParams.parse(params);
    return { ...p, takeId: requireTakeId(this.deps, p.takeId), venue: "vault" as const, action: "trim" };
  }
  async coreAction(n: { takeId: string; pct: number; reason: string; requestId: string }): Promise<TrimCore> {
    if (!this.deps.executor.trimTake) throw new ToolInputError("the executor does not support trimming");
    return { raw: { takeId: n.takeId, pct: n.pct }, humanMessage: `Trimming ${n.pct}% of take ${n.takeId}.`, ...n };
  }
  override async shouldSecondaryAction(_core: unknown, context: Context): Promise<boolean> {
    return !isReturnBytesMode(context.mode);
  }
  override async secondaryAction(core: unknown): Promise<ToolOutput> {
    const c = core as TrimCore;
    return reportOutput(await this.deps.executor.trimTake!(c.takeId, c.pct, c.reason, c.requestId), "Trim");
  }
}

// --- flash strategy passthrough ----------------------------------------------------------------------------------------------

/** The model chooses the strategy and amounts, never the account: the account is the configured vault/operator. */
export const FlashParamsSchema = FlashRequestSchema.omit({ account: true }).extend({ takeId: TakeIdSchema.optional() });

interface FlashCore extends ToolOutput {
  tx: TxRequest;
  flashPlan: FlashPlan;
}

export class FlashStrategyTool extends BaseTransactionTool {
  method = TOOL_NAMES.flashStrategy;
  name = "Flash strategy";
  description = "Plan and run a flash-loan strategy (liquidation, refinance, leverage) on Bonzo testnet. Minimum-profit and health-factor checks revert on-chain.";
  parameters = FlashParamsSchema;
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof FlashParamsSchema>) {
    const p = FlashParamsSchema.parse(params);
    const asset = p.assets[0]!;
    return {
      ...p,
      venue: "bonzo" as const,
      action: "flash",
      assetIn: asset,
      amountIn: p.amount,
      leverage: p.maxLeverage,
      usdValue: await usdOf(this.deps, asset, p.amount),
    };
  }
  async coreAction(n: FlashRequest & { usdValue?: number }): Promise<FlashCore> {
    if (!this.deps.flash) throw new ToolInputError("flash strategies are not configured");
    const { usdValue: _usd, ...rest } = n as FlashRequest & { usdValue?: number; venue?: string; action?: string; assetIn?: string; amountIn?: string; leverage?: number };
    const request = FlashRequestSchema.parse({ ...rest, account: this.deps.account });
    const flashPlan = await this.deps.flash.planFlash(request);
    return {
      raw: { premium: flashPlan.premium, expectedProfit: flashPlan.expectedProfit ?? null, hfBefore: flashPlan.hfBefore, hfAfterExpected: flashPlan.hfAfterExpected, simulationOk: flashPlan.simulationOk ?? null },
      humanMessage: `Flash ${request.strategy}: premium ${flashPlan.premium}, expected profit ${flashPlan.expectedProfit ?? "n/a"}.`,
      tx: flashPlan.tx,
      flashPlan,
    };
  }
  override async shouldSecondaryAction(_core: unknown, context: Context): Promise<boolean> {
    return !isReturnBytesMode(context.mode);
  }
  override async secondaryAction(core: unknown): Promise<ToolOutput> {
    const c = core as FlashCore;
    const run = await this.deps.flash!.executeFlash(c.flashPlan, {});
    const ok = run.status === "settled" || run.status === "dry_run" || run.status === "simulated";
    return ok
      ? {
          raw: { status: "SUCCESS", transactionId: run.txId, flashStatus: run.status, dryRun: run.status === "dry_run", hfAfter: run.hfAfter ?? null, profit: run.profit ?? null },
          humanMessage: `Flash ${run.strategy}: ${run.status}${run.txId ? ` in ${run.txId}` : ""}.`,
        }
      : { raw: { status: "ERROR", error: run.error ?? run.status, flashStatus: run.status }, humanMessage: `Flash ${run.strategy} did not complete: ${run.error ?? run.status}` };
  }
}
