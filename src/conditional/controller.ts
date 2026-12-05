// Conditional takes controller: picks the mechanism when a take is armed, keeps the trigger row in step, cancels, and tracks SODAX
// limit orders (fill -> open, failure -> rejected, expiry -> cancel the intent and expire the take).
// The price-watcher mechanism itself stays in src/services/triggers.ts (it only sees `watcher` takes).
import type { TakeRepo } from "../api/repo.js";
import type { TakeRecord } from "../api/types.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, GraphEvents, Stoppable } from "../shared/ports.js";
import type { Catalog, Network, TakeStatus } from "../shared/schemas.js";
import type { LimitOrderPort } from "./limit-order.js";
import { selectMechanism, type Selection } from "./select.js";
import { CANCELLED_REASON, type TriggerSpec } from "./spec.js";
import type { ConditionalStore } from "./store.js";

/** The seam TakeService calls (api/service.ts): after a take is armed, and when the owner cancels it. */
export interface ConditionalHooks {
  onArmed(take: TakeRecord): Promise<void>;
  onCancel(take: TakeRecord): Promise<void>;
}

export interface ConditionalDeps {
  repo: TakeRepo;
  store: ConditionalStore;
  network: Network;
  catalog: Catalog;
  /** Absent: every conditional take is watched by the price trigger loop. */
  limit?: LimitOrderPort;
  events?: GraphEvents;
  fundingAsset?: string;
  clock?: Clock;
  logger?: Logger;
}

export type LimitOutcome = "waiting" | "filled" | "failed" | "expired" | "cancel_failed" | "skipped";

export interface ConditionalTakes extends ConditionalHooks {
  select(spec: Pick<TriggerSpec, "pair" | "op">): Selection;
  /** One pass over the armed SODAX limit orders: take id -> what happened. */
  trackLimitOrders(): Promise<Record<string, LimitOutcome>>;
}

export function createConditionalTakes(deps: ConditionalDeps): ConditionalTakes {
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("conditional");
  const iso = () => new Date(clock.now()).toISOString();
  const publish = (takeId: string, status: TakeStatus) => deps.events?.publish(takeId, { kind: "take_status", takeId, ts: iso(), status });

  const select = (spec: Pick<TriggerSpec, "pair" | "op">): Selection =>
    deps.limit ? selectMechanism({ network: deps.network, spec, catalog: deps.catalog, fundingAsset: deps.fundingAsset }) : { mechanism: "watcher", reason: "not_mainnet" };

  async function onArmed(take: TakeRecord): Promise<void> {
    const spec = take.intake.condition;
    if (!spec) return;
    await deps.store.ensure(take.id, spec);
    await deps.store.transition(take.id, "armed");
    const selection = select(spec);
    if (selection.mechanism === "watcher" || !deps.limit) {
      await deps.store.setMechanism(take.id, "watcher", selection.reason);
      return;
    }
    try {
      const order = await deps.limit.build({ takeId: take.id, spec, amountUsd: take.amountUsd });
      const { intentId, dryRun } = await deps.limit.submit(take.id, order);
      await deps.store.setMechanism(take.id, "sodax_limit", dryRun ? "dry-run limit order" : "limit order submitted");
      await deps.store.recordIntent(take.id, { intentId, request: JSON.parse(JSON.stringify(order.request, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as Record<string, unknown>, status: "pending" });
    } catch (err) {
      // Selection is deterministic; a venue failure at build/submit time degrades to the price watcher instead of leaving the take unwatched.
      logger.warn("limit order unavailable; watching the price instead", { takeId: take.id, err: String(err) });
      await deps.store.setMechanism(take.id, "watcher", `limit order failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function onCancel(take: TakeRecord): Promise<void> {
    const row = await deps.store.get(take.id);
    if (row?.mechanism === "sodax_limit" && row.intentId && deps.limit) {
      // A failed cancel throws: the order may still fill, so the take must not be reported cancelled.
      await deps.limit.cancel(row.intentId);
    }
    if (take.intake.condition) await deps.store.ensure(take.id, take.intake.condition);
    await deps.store.transition(take.id, "cancelled", CANCELLED_REASON);
  }

  async function trackOne(takeId: string): Promise<LimitOutcome> {
    const row = await deps.store.get(takeId);
    const take = await deps.repo.getTake(takeId);
    if (!row || !take || take.status !== "armed" || row.state !== "armed" || row.mechanism !== "sodax_limit" || !deps.limit) return "skipped";
    if (row.spec.expiresAt && clock.now() > Date.parse(row.spec.expiresAt)) {
      if (row.intentId) {
        try {
          await deps.limit.cancel(row.intentId);
        } catch (err) {
          logger.error("could not cancel expired limit order; will retry", { takeId, err: String(err) });
          return "cancel_failed";
        }
      }
      if (!(await deps.store.transition(takeId, "expired"))) return "skipped";
      await deps.repo.setStatus(takeId, "expired");
      publish(takeId, "expired");
      return "expired";
    }
    if (!row.intentId) return "skipped";
    const status = await deps.limit.status(row.intentId);
    if (status.state === "pending") {
      await deps.store.setIntentStatus(takeId, "pending");
      return "waiting";
    }
    if (status.state === "failed") {
      if (!(await deps.store.transition(takeId, "rejected", status.detail ?? "limit order failed"))) return "skipped";
      await deps.repo.setIntake(takeId, { ...take.intake, rejectedReason: status.detail ?? "limit order failed" });
      await deps.repo.setStatus(takeId, "rejected");
      publish(takeId, "rejected");
      return "failed";
    }
    // Settled. The transition succeeds for exactly one caller, so concurrent passes open the take once.
    if (!(await deps.store.transition(takeId, "fired", "limit order filled"))) return "skipped";
    await deps.store.setIntentStatus(takeId, "settled");
    await deps.repo.setIntake(takeId, { ...take.intake, condition: undefined });
    await deps.repo.setStatus(takeId, "open");
    publish(takeId, "open");
    logger.info("limit order filled", { takeId, txHashes: status.txHashes });
    return "filled";
  }

  async function trackLimitOrders(): Promise<Record<string, LimitOutcome>> {
    const out: Record<string, LimitOutcome> = {};
    for (const row of await deps.store.listArmed("sodax_limit", deps.network)) {
      try {
        out[row.takeId] = await trackOne(row.takeId);
      } catch (err) {
        logger.error("limit order tracking failed", { takeId: row.takeId, err: String(err) });
        out[row.takeId] = "skipped";
      }
    }
    return out;
  }

  return { select, onArmed, onCancel, trackLimitOrders };
}

export interface LimitOrderTrackerOptions {
  intervalMs?: number;
  clock?: Clock;
  logger?: Logger;
}

/** Loop over `trackLimitOrders`. */
export function startLimitOrderTracker(conditional: Pick<ConditionalTakes, "trackLimitOrders">, options: LimitOrderTrackerOptions = {}): Stoppable {
  const clock = options.clock ?? systemClock;
  const logger = options.logger ?? createLogger("limit-orders");
  const abort = new AbortController();
  const aborted = new Promise<void>((resolve) => abort.signal.addEventListener("abort", () => resolve(), { once: true }));
  const loop = (async () => {
    while (!abort.signal.aborted) {
      await conditional.trackLimitOrders().catch((err: unknown) => logger.warn("limit order pass failed", { err: String(err) }));
      await Promise.race([clock.sleep(options.intervalMs ?? 30_000, abort.signal).catch(() => undefined), aborted]);
    }
  })();
  return {
    async stop() {
      abort.abort();
      await loop;
    },
  };
}
