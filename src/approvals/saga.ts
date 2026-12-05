// Saga resume (N7). When an approval resolved (the schedule executed, expired, or was deleted) the take's plan is run again with
// `resume: true`: steps that already settled are reused from the ledger, the approved step is settled from the approval by the
// executor's reconcile (the schedule IS the execution, nothing is sent), and the remaining steps continue. A failed approval fails
// its step without a transaction id, which triggers the usual compensation of the steps that did settle.
import { createLogger, type Logger } from "../lib/log.js";
import type { ExecutorPort } from "../shared/ports.js";
import type { ExecutionReport } from "../shared/schemas.js";
import type { ApprovalRecord } from "./types.js";

export interface ResumerExecutor extends Pick<ExecutorPort, "executePlan" | "exitTake"> {
  /** Needed to resume an owner-approved conviction trim (S6). */
  trimTake?: (takeId: string, pct: number, reason: string, requestId: string) => Promise<ExecutionReport>;
}

export function createApprovalResumer(deps: { executor: ResumerExecutor; logger?: Logger }): (record: ApprovalRecord) => Promise<void> {
  const logger = deps.logger ?? createLogger("approvals");
  return async (record) => {
    const plan = record.payload.plan;
    // An owner-approved conviction trim / exit (S6): its unwind step is waiting on the schedule. Run the same unwind again: the executor
    // finds the step's ledger row, settles it from the resolved approval (nothing is sent) and does the leg bookkeeping. An expired or
    // deleted approval fails the step the same way, so the take stays open for the next decision.
    const decision = record.payload.decision;
    if (!plan && record.payload.source === "decision" && decision) {
      try {
        const report =
          decision.action === "exit"
            ? await deps.executor.exitTake(record.takeId, decision.reason, "agent")
            : deps.executor.trimTake && decision.requestId
              ? await deps.executor.trimTake(record.takeId, decision.pct, decision.reason, decision.requestId)
              : undefined;
        if (!report) logger.warn("cannot resume an approved trim: no trimTake or request id", { approvalId: record.id, takeId: record.takeId });
        else logger.info("conviction decision resumed after approval", { approvalId: record.id, takeId: record.takeId, decision: decision.action, approval: record.status, take: report.status });
      } catch (err) {
        logger.warn("conviction decision could not be resumed", { approvalId: record.id, takeId: record.takeId, error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
      return;
    }
    // Vault owner actions (N8) are not part of a take's plan: their schedule executing is all there is to it.
    if (!plan && record.payload.source === "owner") return;
    if (!plan) {
      logger.warn("approval has no stored plan; nothing to resume", { approvalId: record.id, takeId: record.takeId });
      return;
    }
    try {
      const report = await deps.executor.executePlan(record.takeId, plan, { resume: true, dryRun: false });
      logger.info("saga resumed after approval", { approvalId: record.id, takeId: record.takeId, approval: record.status, take: report.status });
    } catch (err) {
      // A closed or expired take cannot run a plan any more: the approval is moot, do not retry forever.
      if (err instanceof Error && /refusing to execute a plan/.test(err.message)) {
        logger.warn("take no longer accepts a plan; approval left unresumed", { approvalId: record.id, takeId: record.takeId, error: err.message });
        return;
      }
      throw err;
    }
  };
}
