// Wiring of rule modules into the running services (PROPOSAL 6.8): an executor wrapper that installs a take's module once the take is
// open, and a keeper pass that pokes modules whose rule fired. Both are best effort: a failure here never fails the take.
import { createLogger, type Logger } from "../lib/log.js";
import type { ExecutorPort } from "../shared/ports.js";
import type { ExecutionReport, Plan } from "../shared/schemas.js";
import type { RuleInstallResult, RuleService } from "./service.js";
import type { RuleStore } from "./store.js";

/**
 * Executor whose executePlan, once the take is open (`open` or `partial`), compiles its kill conditions, deploys and registers the rule
 * module, and marks the conditions it enforces as on-chain. The run is dry unless the plan run was live (`options.dryRun === false` with
 * LIVE_TX=1, which `RuleService` checks again). The executor's report is returned untouched.
 */
export function withRuleModules<T extends ExecutorPort>(
  executor: T,
  rules: Pick<RuleService, "install">,
  options: { logger?: Logger; onResult?: (result: RuleInstallResult) => void } = {},
): T {
  const logger = options.logger ?? createLogger("rules");
  return {
    ...executor,
    executePlan: async (takeId: string, plan: Plan, runOptions) => {
      const report: ExecutionReport = await executor.executePlan(takeId, plan, runOptions);
      if (report.status === "open" || report.status === "partial") {
        try {
          const result = await rules.install(takeId, { dryRun: runOptions?.dryRun === true ? true : undefined });
          options.onResult?.(result);
          if (result.status === "failed") logger.warn("rule module install failed", { takeId, error: result.error });
          else if (result.status !== "none") logger.info("rule module", { takeId, status: result.status, module: result.module, dryRun: result.dryRun });
        } catch (err) {
          logger.warn("rule module install threw", { takeId, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return report;
    },
  };
}

export interface KeeperPass {
  checked: number;
  poked: string[];
  failed: { takeId: string; error: string }[];
}

/** One keeper pass: every open take with a module is read (`check()`), and a fired rule is poked. Dry unless LIVE_TX=1 (checked by the service). */
export async function keepRuleModules(rules: Pick<RuleService, "poke">, store: Pick<RuleStore, "openModules">, logger: Logger = createLogger("rules")): Promise<KeeperPass> {
  const pass: KeeperPass = { checked: 0, poked: [], failed: [] };
  for (const { takeId } of await store.openModules()) {
    pass.checked++;
    try {
      const result = await rules.poke(takeId);
      if (result.status === "poked" || result.status === "dry_run") pass.poked.push(takeId);
      else if (result.status === "failed") pass.failed.push({ takeId, error: result.error ?? "poke failed" });
    } catch (err) {
      pass.failed.push({ takeId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (pass.poked.length > 0 || pass.failed.length > 0) logger.info("rule keeper pass", { ...pass });
  return pass;
}
