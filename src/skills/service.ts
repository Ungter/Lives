// Skills service (N9): save macros (explicit step list or derived from a successful take), list them, and run them. A run expands the
// macro to a Plan with fresh idempotency keys and hands it to the ExecutorPort, which gates every step with the policy engine (preTool,
// postNormalize, postCore), simulates, compensates and publishes LEG_EXECUTED per step. Nothing here sends a transaction or skips a
// policy stage: without LIVE_TX=1 (or with dry:true) the executor only simulates.
import { createPgTakeRepo } from "../api/repo.pg.js";
import type { TakeRepo } from "../api/repo.js";
import type { Db } from "../db/client.js";
import type { Logger } from "../lib/log.js";
import { createLogger } from "../lib/log.js";
import { makeTakeId } from "../shared/ids.js";
import type { Clock, ExecutorPort, HcsPublisher, VenueAdapter } from "../shared/ports.js";
import type { Catalog, ExecutionReport, Network, Plan } from "../shared/schemas.js";
import { upsertLegs } from "../executor/store.js";
import { expandMacro, newInvocationId, type ExpandContext } from "./expand.js";
import { attachMacroLegs } from "./legs.js";
import { macroFromTake } from "./from-take.js";
import { MacroError, type Macro } from "./schema.js";
import { getMacro, listMacros, saveMacro } from "./store.js";

export interface SkillsDeps {
  db: Db;
  executor: ExecutorPort;
  network: Network;
  venues: readonly VenueAdapter[];
  hcs?: HcsPublisher;
  clock?: Clock;
  catalog?: Catalog;
  /** Oracle USD value of an amount (the tools' `usdOf`). */
  usdOf?: ExpandContext["usdOf"];
  /** Take rows for runs that do not name an existing take (default: the Postgres repo). */
  repo?: Pick<TakeRepo, "ensureUser" | "insertTake" | "getTake">;
  /** The take's funding asset (cash, never a leg). Default USDC. */
  fundingAsset?: string;
  /** Slippage used to quote `$stepOut` amounts when a step has none. */
  defaultSlippageBps?: number;
  logger?: Logger;
}

export type SaveMacroRequest =
  | { definition: unknown }
  | { takeId: string; name: string; description?: string; includeSimulated?: boolean };

export interface RunMacroRequest {
  params?: Record<string, unknown>;
  /** Attach the run to this take; default: a new take is opened for the invocation. */
  takeId?: string;
  notionalUsd?: number;
  /** true = simulate only. false/undefined = the executor decides (dry-run unless LIVE_TX=1). */
  dry?: boolean;
  /** Same id = same idempotency keys (a retry resumes); default: a fresh id per call. */
  invocationId?: string;
}

export interface MacroRun {
  macroId: string;
  invocationId: string;
  takeId: string;
  plan: Plan;
  report: ExecutionReport;
}

export interface SkillsApi {
  list(userId: string): Promise<Macro[]>;
  get(userId: string, id: string): Promise<Macro | undefined>;
  save(userId: string, request: SaveMacroRequest): Promise<Macro>;
  run(userId: string, macroId: string, request?: RunMacroRequest): Promise<MacroRun>;
}

export function createSkills(deps: SkillsDeps): SkillsApi {
  const logger = deps.logger ?? createLogger("skills");
  const repo = deps.repo ?? createPgTakeRepo(deps.db);
  const store = { db: deps.db, hcs: deps.hcs, clock: deps.clock, logger };

  const quoteOut: ExpandContext["quoteOut"] = async (r) => {
    const adapter = deps.venues.find((v) => v.id === r.venue && v.networks.includes(deps.network) && v.actions.includes(r.action));
    if (!adapter) throw new MacroError("unavailable", `no ${r.venue} adapter for ${r.action} on ${deps.network}`);
    const quote = await adapter.quote({ network: deps.network, action: r.action, assetIn: r.assetIn, assetOut: r.assetOut, amountIn: r.amountIn, slippageBps: r.slippageBps ?? deps.defaultSlippageBps ?? 50 });
    return BigInt(quote.minAmountOut);
  };

  return {
    list: (userId) => listMacros(deps.db, userId, { logger }),
    get: (userId, id) => getMacro(deps.db, userId, id),

    async save(userId, request) {
      await repo.ensureUser(userId);
      if ("definition" in request) return saveMacro(store, { userId, definition: request.definition });
      const definition = await macroFromTake(deps.db, { userId, ...request });
      return saveMacro(store, { userId, definition, sourceTakeId: request.takeId });
    },

    async run(userId, macroId, request = {}) {
      const macro = await getMacro(deps.db, userId, macroId);
      if (!macro) throw new MacroError("not_found", `macro ${macroId} not found`);
      const invocationId = request.invocationId ?? newInvocationId();
      // Deterministic per invocation: a retry with the same invocation id lands on the same take and the same step keys.
      const takeId = request.takeId ?? makeTakeId(`${macro.id}:${invocationId}`);
      const expanded = await expandMacro(macro, request.params ?? {}, {
        takeId,
        network: deps.network,
        invocationId,
        ...(request.notionalUsd !== undefined ? { notionalUsd: request.notionalUsd } : {}),
        ...(deps.catalog ? { catalog: deps.catalog } : {}),
        ...(deps.usdOf ? { usdOf: deps.usdOf } : {}),
        quoteOut,
      });
      // The legs the run opens, with exit routes from the venue adapters, so exitTake can unwind a macro take (refused here, before any
      // step executes, when a position has no exit route).
      const { plan, legs } = await attachMacroLegs(macro.definition, expanded, { network: deps.network, invocationId, venues: deps.venues, ...(deps.fundingAsset ? { fundingAsset: deps.fundingAsset } : {}) });
      const existing = await repo.getTake(takeId);
      if (existing && existing.userId !== userId) throw new MacroError("not_found", `take ${takeId} not found`);
      if (!existing) {
        if (request.takeId) throw new MacroError("not_found", `take ${takeId} not found`);
        await repo.insertTake({
          id: takeId,
          userId,
          text: `Macro: ${macro.name}`.slice(0, 280),
          network: deps.network,
          amountUsd: Math.max(plan.notionalUsd, 0.01),
          status: "armed",
          intake: { questions: [], clarifications: [], approval: "none" },
        });
      }
      if (legs.length > 0) await upsertLegs(deps.db, takeId, legs);
      const report = await deps.executor.executePlan(takeId, plan, request.dry === true ? { dryRun: true } : {});
      return { macroId: macro.id, invocationId, takeId, plan, report };
    },
  };
}
