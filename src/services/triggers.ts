// Entry triggers for conditional takes ("buy if HBAR < 0.05"): the API arms them (status `armed`, condition in the take's intake record);
// this loop watches the pair and, once, either executes the confirmed plan or parks it for owner approval (same autonomy rules as confirm).
import type { Db } from "../db/client.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { TakeRepo } from "../api/repo.js";
import type { Clock, ExecutorPort, GraphEvents, PriceSource, Stoppable } from "../shared/ports.js";
import type { Network, Profile } from "../shared/schemas.js";

export interface TriggerStore {
  /** Ids of armed takes on the network. */
  listArmed(): Promise<string[]>;
  /** True exactly once per key, across restarts and processes. */
  claim(key: string): Promise<boolean>;
}

export function createPgTriggerStore(db: Db, network: Network): TriggerStore {
  return {
    async listArmed() {
      // SODAX limit orders are tracked by the limit-order tracker (src/conditional), not by price.
      const res = await db.query<{ id: string }>(
        `SELECT t.id FROM takes t LEFT JOIN conditional_triggers c ON c.take_id = t.id
         WHERE t.status = 'armed' AND t.network = $1 AND COALESCE(c.mechanism, 'watcher') = 'watcher' ORDER BY t.created_at`,
        [network],
      );
      return res.rows.map((r) => r.id);
    },
    async claim(key) {
      const res = await db.query("INSERT INTO watcher_state (key, value, updated_at) VALUES ($1, '{}'::jsonb, now()) ON CONFLICT (key) DO NOTHING", [key]);
      return (res.rowCount ?? 0) > 0;
    },
  };
}

export interface EntryTriggerDeps {
  repo: TakeRepo;
  store: TriggerStore;
  prices: PriceSource;
  executor: ExecutorPort;
  events?: GraphEvents;
  getProfile(userId: string): Promise<Profile>;
  /** LIVE_TX=1: executions may send. Otherwise the executor runs dry. */
  liveTx: boolean;
  clock?: Clock;
  logger?: Logger;
  /** Poll cadence. Default 15 s. */
  intervalMs?: number;
  /** Ignore prices older than this. Default 120 s. */
  maxPriceAgeSec?: number;
}

export type TriggerOutcome = "waiting" | "stale" | "expired" | "executed" | "awaiting_approval" | "skipped";

export interface EntryTriggers extends Stoppable {
  /** One pass over the armed takes: take id -> what happened. */
  tickOnce(): Promise<Record<string, TriggerOutcome>>;
}

export function startEntryTriggers(deps: EntryTriggerDeps): EntryTriggers {
  const logger = deps.logger ?? createLogger("triggers");
  const clock = deps.clock ?? systemClock;
  const maxAge = deps.maxPriceAgeSec ?? 120;
  const abort = new AbortController();
  const aborted = new Promise<void>((resolve) => abort.signal.addEventListener("abort", () => resolve(), { once: true }));
  const iso = () => new Date(clock.now()).toISOString();

  async function handle(takeId: string): Promise<TriggerOutcome> {
    const take = await deps.repo.getTake(takeId);
    const condition = take?.intake.condition;
    if (!take || take.status !== "armed" || !condition || !take.plan) return "skipped";
    if (condition.expiresAt && clock.now() > Date.parse(condition.expiresAt)) {
      await deps.repo.setStatus(takeId, "expired");
      deps.events?.publish(takeId, { kind: "take_status", takeId, ts: iso(), status: "expired" });
      return "expired";
    }
    const tick = await deps.prices.latest(condition.pair).catch(() => undefined);
    if (!tick || clock.now() / 1000 - tick.publishTime > maxAge) return "stale";
    const met = condition.op === "<" ? tick.price < condition.level : tick.price > condition.level;
    if (!met) return "waiting";
    if (!(await deps.store.claim(`entry-trigger:${takeId}`))) return "skipped";
    logger.info("entry condition met", { takeId, pair: condition.pair, price: tick.price });

    const { autonomyLevel } = await deps.repo.ensureUser(take.userId);
    const profile = await deps.getProfile(take.userId);
    const needsApproval = autonomyLevel === "ask" || (autonomyLevel === "threshold" && take.amountUsd > profile.autonomyThresholdUsd);
    // The condition has fired: it must not arm the take again.
    const intake = { ...take.intake, condition: undefined };
    if (needsApproval) {
      await deps.repo.setIntake(takeId, { ...intake, approval: "awaiting_approval" });
      await deps.repo.setStatus(takeId, "draft");
      deps.events?.publish(takeId, { kind: "take_status", takeId, ts: iso(), status: "draft" });
      return "awaiting_approval";
    }
    await deps.repo.setIntake(takeId, intake);
    const report = await deps.executor.executePlan(takeId, take.plan, { dryRun: !deps.liveTx });
    const stored = await deps.repo.getTake(takeId);
    if (stored && stored.status !== report.status) {
      await deps.repo.setStatus(takeId, report.status);
      deps.events?.publish(takeId, { kind: "take_status", takeId, ts: iso(), status: report.status });
    }
    return "executed";
  }

  async function tickOnce(): Promise<Record<string, TriggerOutcome>> {
    const out: Record<string, TriggerOutcome> = {};
    for (const id of await deps.store.listArmed()) {
      try {
        out[id] = await handle(id);
      } catch (err) {
        logger.error("entry trigger failed", { takeId: id, err: String(err) });
        out[id] = "skipped";
      }
    }
    return out;
  }

  const loop = (async () => {
    while (!abort.signal.aborted) {
      await tickOnce().catch((err: unknown) => logger.warn("trigger pass failed", { err: String(err) }));
      // Race with the abort so a clock that ignores the signal (the manual test clock) cannot hold stop() up.
      await Promise.race([clock.sleep(deps.intervalMs ?? 15_000, abort.signal).catch(() => undefined), aborted]);
    }
  })();

  return {
    tickOnce,
    async stop() {
      abort.abort();
      await loop;
    },
  };
}
