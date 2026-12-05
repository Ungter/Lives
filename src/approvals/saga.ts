// Saga resume (N7). When an approval resolved (the schedule executed, expired, or was deleted) the take's plan is run again with
// `resume: true`: steps that already settled are reused from the ledger, the approved step is settled from the approval by the
// executor's reconcile (the schedule IS the execution, nothing is sent), and the remaining steps continue. A failed approval fails
// its step without a transaction id, which triggers the usual compensation of the steps that did settle.
import { createLogger, type Logger } from "../lib/log.js";
import type { ExecutorPort } from "../shared/ports.js";
import type { ApprovalRecord } from "./types.js";

export function createApprovalResumer(deps: { executor: Pick<ExecutorPort, "executePlan">; logger?: Logger }): (record: ApprovalRecord) => Promise<void> {
  const logger = deps.logger ?? createLogger("approvals");
  return async (record) => {
    const plan = record.payload.plan;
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
