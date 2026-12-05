// Macro skill tools (N9): list_macros_tool (plan phase, read-only) and run_macro_tool (execute phase). Running a macro is not a policy
// bypass: the executor gates every expanded step (preTool, postNormalize, postCore) and the HAK hooks wrap this tool like any other.
// The model supplies parameter values only; the macro bounds them, and it can never set the notional USD that sizes a step's policy
// value (that comes from the oracle), nor dry-run, nor addresses.
import { BaseQueryTool, BaseTransactionTool, isReturnBytesMode, type Context } from "@hashgraph/hedera-agent-kit";
import { z } from "zod";
import type { ExecutionReport } from "../shared/schemas.js";
import { TakeIdSchema } from "../shared/schemas.js";
import { ToolInputError, TOOL_NAMES, outputFromReport, type ToolOutput } from "./common.js";
import type { ToolDeps } from "./types.js";

export class ListMacrosTool extends BaseQueryTool {
  method = TOOL_NAMES.listMacros;
  name = "List macros";
  description = "List the user's saved macro skills (parameterized sequences of venue actions) with their parameters and steps.";
  parameters = z.object({});
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams() {
    return {};
  }
  async coreAction(): Promise<ToolOutput> {
    if (!this.deps.macros) throw new ToolInputError("macro skills are not configured");
    const macros = await this.deps.macros.list();
    return {
      raw: { macros },
      humanMessage: macros.length ? macros.map((m) => `${m.id}: ${m.name} (${m.steps.join(" -> ")})`).join("; ") : "No saved macros.",
    };
  }
  override async shouldSecondaryAction(): Promise<boolean> {
    return false;
  }
}

const RunParams = z.object({
  macroId: z.string().regex(/^macro_[0-9a-f]{12}$/, "expected a macro id from list_macros_tool"),
  params: z.record(z.union([z.string().max(80), z.number()])).default({}).describe("values for the macro's declared parameters (amounts in base units)"),
  takeId: TakeIdSchema.optional().describe("attach the run to this take; defaults to the active take, else a new take is opened"),
  requestId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{4,40}$/)
    .optional()
    .describe("idempotency token: reuse it to retry the same invocation safely; omit it to run the macro again"),
});

interface RunCore extends ToolOutput {
  run: { macroId: string; params: Record<string, string | number>; takeId?: string; requestId?: string };
}

export class RunMacroTool extends BaseTransactionTool {
  method = TOOL_NAMES.runMacro;
  name = "Run macro";
  description = "Run a saved macro skill with parameter values. Every step is policy-checked and simulated like a normal action; dry-run unless live trading is enabled.";
  parameters = RunParams;
  constructor(private readonly deps: ToolDeps) {
    super();
  }
  async normalizeParams(params: z.infer<typeof RunParams>) {
    const p = RunParams.parse(params);
    return { ...p, takeId: p.takeId ?? this.deps.getTakeId?.(), action: "runMacro" };
  }
  async coreAction(n: z.infer<typeof RunParams> & { takeId?: string }): Promise<RunCore> {
    if (!this.deps.macros) throw new ToolInputError("macro skills are not configured");
    return {
      raw: { macroId: n.macroId },
      humanMessage: `Running macro ${n.macroId}.`,
      run: { macroId: n.macroId, params: n.params, ...(n.takeId ? { takeId: n.takeId } : {}), ...(n.requestId ? { requestId: n.requestId } : {}) },
    };
  }
  override async shouldSecondaryAction(_core: unknown, context: Context): Promise<boolean> {
    return !isReturnBytesMode(context.mode);
  }
  override async secondaryAction(core: unknown): Promise<ToolOutput> {
    const { run } = core as RunCore;
    const result = await this.deps.macros!.run({
      macroId: run.macroId,
      params: run.params,
      ...(run.takeId ? { takeId: run.takeId } : {}),
      ...(run.requestId ? { invocationId: run.requestId } : {}),
    });
    return reportOutput(result.report, `Macro ${run.macroId}`, result.takeId);
  }
}

function reportOutput(report: ExecutionReport, label: string, takeId: string): ToolOutput {
  const stopped = report.steps.find((s) => s.status === "failed" || s.status === "submitted" || s.status === "skipped" || s.status === "compensated");
  if (stopped) return outputFromReport(report, stopped.status === "skipped" || stopped.status === "compensated" ? (report.steps.find((s) => s.status === "failed") ?? stopped) : stopped, label);
  return {
    raw: { status: "SUCCESS", takeId, dryRun: report.dryRun, takeStatus: report.status, steps: report.steps.length, spendRecorded: true },
    humanMessage: `${label}: ${report.dryRun ? "simulated only (dry run); nothing was sent" : report.status} (${report.steps.length} steps).`,
  };
}
