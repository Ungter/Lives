// Off-chain trigger engine (PROPOSAL 6.9): cheap deterministic rules on every price event and on a timer; the LLM is only woken
// (onFire) after a rule fired and the exit ran. One exit per take, guarded by a DB claim.
import type { Db } from "../db/client.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { recordDecisionNode } from "../agent/evidence/decisions.js";
import { latestConviction } from "../agent/evidence/store.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { Clock, ExecutorPort, GraphEvents, HcsPublisher, PriceSource, Stoppable, Unsubscribe } from "../shared/ports.js";
import {
  KillConditionSchema,
  type ExecutionReport,
  type ExitSource,
  type KillCondition,
  type KillEvaluation,
  type KillSnapshot,
  type Network,
  type PricePair,
  type PriceTick,
} from "../shared/schemas.js";
import { USD_STABLES, usdPairFor } from "./feeds.js";
import { DEFAULT_MAX_CONFIDENCE_RATIO, checkPrice, evaluateKillConditions, markToMarket, type MarkLeg } from "./kill.js";
import { createMirrorPoller, type MirrorEvent, type MirrorWatch } from "./mirror-poller.js";

/** Read port for lending health factors (Bonzo). Returns null/undefined when the account has no debt or the read failed. */
export interface HealthFactorReader {
  read(market: string, take: { id: string; userId: string }): Promise<number | null | undefined>;
}

export interface FireInfo {
  takeId: string;
  /** The conditions that fired. */
  triggered: KillEvaluation[];
  reason: string;
  report: ExecutionReport;
}

export interface WatcherDeps {
  network: Network;
  db: Db;
  prices: PriceSource;
  executor: ExecutorPort;
  hcs: HcsPublisher;
  mirror?: MirrorClient;
  events?: GraphEvents;
  clock?: Clock;
  logger?: Logger;
  /** Lending health factors for healthFactorBelow conditions. Without it those conditions are undecidable. */
  healthFactors?: HealthFactorReader;
  /** Entry prices per asset (USD) for drawdown marks. Default: the first usable prices the watcher saw for the open take. */
  entryPrices?: (take: { id: string; legs: readonly WatchedLeg[] }) => Promise<Record<string, number> | undefined>;
  /** Timer evaluation + take refresh cadence. Default 15s. */
  intervalMs?: number;
  /** Stale-price cutoff in seconds. Default 120. */
  maxPriceAgeSec?: number;
  /** Max confidence/price ratio. Default 0.02. */
  maxConfidenceRatio?: number;
  /** `source` passed to executor.exitTake. Default "agent" (the off-chain monitor is the agent's fast path; on-chain rule modules are "rule"). */
  exitSource?: ExitSource;
  /** After this many ms a pending/partial exit claim may be taken over (crash recovery, partial-exit retry). Default 5 min. */
  claimTtlMs?: number;
  /** How long a health-factor reading stays valid between timer ticks. Default 3 * intervalMs. */
  healthFactorMaxAgeMs?: number;
  /** Wake-up hook for the LLM / agent loop: called only after a rule fired and the exit was attempted. Errors are logged. */
  onFire?: (info: FireInfo) => void | Promise<void>;
  /** Mirror-node sources to poll on every timer tick, with cursors in watcher_state. */
  mirrorWatches?: readonly MirrorWatch[];
  onMirrorEvent?: (event: MirrorEvent) => void | Promise<void>;
}

export interface WatchedLeg {
  id: string;
  asset: string;
  weight: number;
  amountUsd?: number;
  status: string;
}

export interface WatchedCondition {
  /** kill_conditions.id when the condition comes from that table. */
  rowId?: number;
  condition: KillCondition;
}

export interface WatchedTake {
  id: string;
  userId: string;
  amountUsd: number;
  conditions: WatchedCondition[];
  legs: WatchedLeg[];
}

export interface Watcher extends Stoppable {
  /** Reloads open takes and resubscribes to their price pairs. */
  refresh(): Promise<void>;
  /** One full evaluation pass over every watched take. */
  evaluateAll(): Promise<void>;
  /** Resolves when no evaluation or exit is in flight. */
  idle(): Promise<void>;
  /** Takes currently watched (after the last refresh). */
  watched(): readonly WatchedTake[];
}

interface TakeRow {
  id: string;
  user_id: string;
  amount_usd: string;
}

/** Open and partial takes with their active kill conditions (kill_conditions rows, else the latest thesis) and legs. */
export async function loadWatchedTakes(db: Db, network: Network): Promise<WatchedTake[]> {
  const takes = await db.query<TakeRow>("SELECT id, user_id, amount_usd FROM takes WHERE network = $1 AND status IN ('open', 'partial') ORDER BY created_at", [network]);
  if (takes.rows.length === 0) return [];
  const ids = takes.rows.map((t) => t.id);
  const rows = await db.query<{ id: string; take_id: string; kind: string; params: Record<string, unknown> }>(
    "SELECT id, take_id, kind, params FROM kill_conditions WHERE take_id = ANY($1::text[]) AND status = 'active' ORDER BY id",
    [ids],
  );
  const theses = await db.query<{ take_id: string; json: { killConditions?: unknown[] } }>(
    "SELECT DISTINCT ON (take_id) take_id, json FROM theses WHERE take_id = ANY($1::text[]) ORDER BY take_id, created_at DESC",
    [ids],
  );
  const legs = await db.query<{ take_id: string; id: string; asset: string; weight: string; amount_usd: string | null; status: string }>(
    "SELECT take_id, id, asset, weight, amount_usd, status FROM legs WHERE take_id = ANY($1::text[]) ORDER BY id",
    [ids],
  );
  return takes.rows.map((t) => {
    const conditions: WatchedCondition[] = [];
    for (const r of rows.rows.filter((x) => x.take_id === t.id)) {
      const parsed = KillConditionSchema.safeParse({ ...r.params, kind: r.kind });
      if (parsed.success) conditions.push({ rowId: Number(r.id), condition: parsed.data });
    }
    if (!rows.rows.some((r) => r.take_id === t.id)) {
      for (const raw of theses.rows.find((x) => x.take_id === t.id)?.json.killConditions ?? []) {
        const parsed = KillConditionSchema.safeParse(raw);
        if (parsed.success) conditions.push({ condition: parsed.data });
      }
    }
    return {
      id: t.id,
      userId: t.user_id,
      amountUsd: Number(t.amount_usd),
      conditions,
      legs: legs.rows
        .filter((l) => l.take_id === t.id)
        .map((l) => ({ id: l.id, asset: l.asset, weight: Number(l.weight), ...(l.amount_usd !== null ? { amountUsd: Number(l.amount_usd) } : {}), status: l.status })),
    };
  });
}

/** Pairs a take needs: every priceCross pair, plus <ASSET>/USD for each open leg when a drawdown condition exists. */
export function pairsForTake(take: WatchedTake): PricePair[] {
  const pairs = new Set<PricePair>();
  let needsMarks = false;
  for (const { condition } of take.conditions) {
    if (condition.kind === "priceCross") pairs.add(condition.pair);
    if (condition.kind === "drawdownBelow") needsMarks = true;
  }
  if (needsMarks) {
    for (const leg of openLegs(take)) if (!USD_STABLES.has(leg.asset.toUpperCase())) pairs.add(usdPairFor(leg.asset));
  }
  return [...pairs];
}

function openLegs(take: WatchedTake): WatchedLeg[] {
  return take.legs.filter((l) => l.status === "open" || l.status === "executing");
}

const entryKey = (takeId: string) => `entry:${takeId}`;
const exitKey = (takeId: string) => `exit:${takeId}`;

export function startWatcher(deps: WatcherDeps): Watcher {
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("watcher");
  const intervalMs = deps.intervalMs ?? 15_000;
  const maxPriceAgeSec = deps.maxPriceAgeSec ?? 120;
  const confidenceOptions = { maxConfidenceRatio: deps.maxConfidenceRatio ?? DEFAULT_MAX_CONFIDENCE_RATIO };
  const exitSource: ExitSource = deps.exitSource ?? "agent";
  const claimTtlSec = (deps.claimTtlMs ?? 5 * 60_000) / 1000;
  const hfMaxAgeMs = deps.healthFactorMaxAgeMs ?? intervalMs * 3;
  const poller = deps.mirror && deps.mirrorWatches?.length ? createMirrorPoller({ db: deps.db, mirror: deps.mirror, clock, scope: `mirror:${deps.network}` }) : undefined;

  const abort = new AbortController();
  const ticks = new Map<PricePair, PriceTick>();
  const healthFactors = new Map<string, { value: number; at: number }>();
  const entryMarks = new Map<string, Record<string, number>>();
  const retryAt = new Map<string, { at: number; failures: number }>();
  const inflight = new Set<string>();
  /** Takes this process already closed; skips pointless evaluations until the next refresh drops them. */
  const exited = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  let takes: WatchedTake[] = [];
  let subscribedKey = "";
  let unsubscribe: Unsubscribe | undefined;
  let stopped = false;

  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.add(promise);
    const done = () => void pending.delete(promise);
    promise.then(done, done);
    return promise;
  };

  const nowSec = () => Math.floor(clock.now() / 1000);
  const priceRecord = (): Record<PricePair, PriceTick> => Object.fromEntries(ticks);

  function resubscribe(): void {
    const pairs = [...new Set(takes.flatMap(pairsForTake))].sort();
    const key = pairs.join(",");
    if (key === subscribedKey) return;
    unsubscribe?.();
    unsubscribe = undefined;
    subscribedKey = key;
    if (pairs.length === 0) return;
    unsubscribe = deps.prices.subscribe(
      pairs,
      (tick) => {
        ticks.set(tick.pair, tick);
        void track(evaluatePair(tick.pair).catch((err: unknown) => logger.error("evaluation failed", { pair: tick.pair, err: String(err) })));
      },
      (err) => logger.warn("price source error", { err: err.message }),
    );
    // Seed the cache so the first timer pass has data even before the stream delivers.
    for (const pair of pairs) {
      void track(
        deps.prices
          .latest(pair)
          .then((tick) => {
            const have = ticks.get(pair);
            if (!have || tick.publishTime > have.publishTime) ticks.set(pair, tick);
          })
          .catch((err: unknown) => logger.debug("latest price unavailable", { pair, err: String(err) })),
      );
    }
  }

  async function refresh(): Promise<void> {
    takes = await loadWatchedTakes(deps.db, deps.network);
    const live = new Set(takes.map((t) => t.id));
    for (const id of [...entryMarks.keys()]) if (!live.has(id)) entryMarks.delete(id);
    for (const id of [...exited]) if (!live.has(id)) exited.delete(id);
    resubscribe();
  }

  /** Entry prices per asset: injected, persisted, or captured now from usable ticks (and persisted). */
  async function entryPricesFor(take: WatchedTake, snapshot: KillSnapshot): Promise<Record<string, number> | undefined> {
    const cached = entryMarks.get(take.id);
    if (cached) return cached;
    const injected = await deps.entryPrices?.({ id: take.id, legs: take.legs });
    let marks = injected;
    if (!marks) {
      const stored = await deps.db.query<{ value: { prices: Record<string, number> } }>("SELECT value FROM watcher_state WHERE key = $1", [entryKey(take.id)]);
      marks = stored.rows[0]?.value.prices;
    }
    if (!marks) {
      const captured: Record<string, number> = {};
      for (const leg of openLegs(take)) {
        const asset = leg.asset.toUpperCase();
        if (USD_STABLES.has(asset)) continue;
        const check = checkPrice(snapshot.prices[usdPairFor(asset)], snapshot, confidenceOptions);
        if (!check.ok) return undefined; // wait until every leg can be marked
        captured[asset] = check.tick.price;
      }
      marks = captured;
      await deps.db.query(
        "INSERT INTO watcher_state (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO NOTHING",
        [entryKey(take.id), JSON.stringify({ prices: marks, at: snapshot.now })],
      );
    }
    entryMarks.set(take.id, marks);
    return marks;
  }

  async function healthFactorsFor(take: WatchedTake, refreshReadings: boolean): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const { condition } of take.conditions) {
      if (condition.kind !== "healthFactorBelow" || !deps.healthFactors) continue;
      const key = `${take.id}:${condition.market}`;
      if (refreshReadings) {
        try {
          const value = await deps.healthFactors.read(condition.market, take);
          if (typeof value === "number" && Number.isFinite(value)) healthFactors.set(key, { value, at: clock.now() });
          else healthFactors.delete(key);
        } catch (err) {
          logger.warn("health factor read failed", { market: condition.market, err: String(err) });
          healthFactors.delete(key);
        }
      }
      const cached = healthFactors.get(key);
      if (cached && clock.now() - cached.at <= hfMaxAgeMs) out[condition.market] = cached.value;
    }
    return out;
  }

  async function buildSnapshot(take: WatchedTake, timer: boolean): Promise<KillSnapshot> {
    const snapshot: KillSnapshot = { now: nowSec(), prices: priceRecord(), healthFactors: {}, maxPriceAgeSec };
    const kinds = new Set(take.conditions.map((c) => c.condition.kind));
    if (kinds.has("healthFactorBelow")) snapshot.healthFactors = await healthFactorsFor(take, timer);
    if (kinds.has("evidence")) {
      const conviction = await latestConviction(deps.db, take.id);
      if (conviction !== undefined) snapshot.conviction = conviction;
    }
    if (kinds.has("drawdownBelow")) {
      const entry = await entryPricesFor(take, snapshot);
      if (entry) {
        const marks: MarkLeg[] = openLegs(take).map((l) => ({ asset: l.asset, entryUsd: l.amountUsd ?? l.weight * take.amountUsd }));
        const result = markToMarket(marks, entry, snapshot.prices, snapshot, confidenceOptions);
        if (result.decidable && result.drawdownBps !== undefined) snapshot.drawdownBps = result.drawdownBps;
      }
    }
    return snapshot;
  }

  async function evaluateTake(take: WatchedTake, timer: boolean): Promise<void> {
    if (stopped || take.conditions.length === 0 || inflight.has(take.id) || exited.has(take.id)) return;
    const retry = retryAt.get(take.id);
    if (retry && clock.now() < retry.at) return;
    const snapshot = await buildSnapshot(take, timer);
    const evaluations = evaluateKillConditions(
      take.conditions.map((c) => c.condition),
      snapshot,
      confidenceOptions,
    );
    const triggered = evaluations.filter((e) => e.triggered && e.decidable);
    if (triggered.length === 0) return;
    await fire(take, triggered);
  }

  async function evaluatePair(pair: PricePair): Promise<void> {
    for (const take of takes) {
      if (pairsForTake(take).includes(pair)) await evaluateTake(take, false);
    }
  }

  async function evaluateAll(): Promise<void> {
    for (const take of takes) {
      try {
        await evaluateTake(take, true);
      } catch (err) {
        logger.error("take evaluation failed", { takeId: take.id, err: String(err) });
      }
    }
  }

  /** INSERT-or-takeover claim: true only for the caller that owns the exit. */
  async function claimExit(takeId: string, reason: string): Promise<boolean> {
    const res = await deps.db.query(
      `INSERT INTO watcher_state (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       WHERE watcher_state.value->>'state' IN ('pending', 'partial') AND watcher_state.updated_at < now() - make_interval(secs => $3)
       RETURNING key`,
      [exitKey(takeId), JSON.stringify({ state: "pending", reason }), claimTtlSec],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async function fire(take: WatchedTake, triggered: KillEvaluation[]): Promise<void> {
    if (inflight.has(take.id)) return;
    inflight.add(take.id);
    try {
      const reason = `kill condition: ${triggered.map((t) => `${t.condition.kind} (${t.reason})`).join("; ")}`.slice(0, 500);
      if (!(await claimExit(take.id, reason))) return;
      logger.info("kill condition fired, exiting take", { takeId: take.id, reason });

      let report: ExecutionReport;
      try {
        report = await deps.executor.exitTake(take.id, reason, exitSource);
      } catch (err) {
        // Release the claim so the exit is retried after a backoff; the executor's idempotency keys make a retry safe.
        await deps.db.query("DELETE FROM watcher_state WHERE key = $1", [exitKey(take.id)]);
        const failures = (retryAt.get(take.id)?.failures ?? 0) + 1;
        retryAt.set(take.id, { at: clock.now() + Math.min(5 * 60_000, 5_000 * 2 ** (failures - 1)), failures });
        logger.error("exitTake failed", { takeId: take.id, err: String(err) });
        return;
      }
      retryAt.delete(take.id);
      const closed = report.status === "closed";
      if (closed) exited.add(take.id);
      await deps.db.query("UPDATE watcher_state SET value = $2::jsonb, updated_at = now() WHERE key = $1", [
        exitKey(take.id),
        JSON.stringify({ state: closed ? "done" : "partial", reason, status: report.status }),
      ]);
      const ruleIds = take.conditions.filter((c) => c.rowId !== undefined && triggered.some((t) => t.condition === c.condition)).map((c) => c.rowId!);
      if (ruleIds.length > 0) {
        await deps.db.query("UPDATE kill_conditions SET status = 'triggered', triggered_at = now() WHERE id = ANY($1::bigint[]) AND status = 'active'", [ruleIds]);
      }
      await afterExit(take, triggered, reason, report);
    } finally {
      inflight.delete(take.id);
    }
  }

  async function afterExit(take: WatchedTake, triggered: KillEvaluation[], reason: string, report: ExecutionReport): Promise<void> {
    const ts = new Date(clock.now());
    // The executor normally publishes EXIT; only fill in when its report does not carry one.
    if (!report.hcs.some((h) => h.type === "EXIT")) {
      try {
        const res = await deps.hcs.publish(
          buildEnvelope({
            type: "EXIT",
            takeId: take.id,
            ts,
            body: {
              reason,
              source: exitSource,
              trigger: triggered.map((t) => ({ kind: t.condition.kind, reason: t.reason, ...(t.observed !== undefined ? { observed: t.observed } : {}) })),
              txIds: report.steps.flatMap((s) => (s.txId ? [s.txId] : [])),
            },
          }),
        );
        deps.events?.publish(take.id, { kind: "hcs", takeId: take.id, ts: ts.toISOString(), type: "EXIT", topicId: res.topicId, seq: res.seq });
      } catch (err) {
        logger.error("EXIT publish failed", { takeId: take.id, err: String(err) });
      }
    }
    try {
      await recordDecisionNode({ db: deps.db, events: deps.events, clock }, take.id, `exit: ${reason}`);
    } catch (err) {
      logger.warn("decision node not recorded", { takeId: take.id, err: String(err) });
    }
    deps.events?.publish(take.id, { kind: "take_status", takeId: take.id, ts: ts.toISOString(), status: report.status });
    try {
      await deps.onFire?.({ takeId: take.id, triggered, reason, report });
    } catch (err) {
      logger.error("onFire hook failed", { takeId: take.id, err: String(err) });
    }
  }

  async function pollMirror(): Promise<void> {
    if (!poller) return;
    for (const watch of deps.mirrorWatches ?? []) {
      try {
        const event = await poller.poll(watch);
        if (event) await deps.onMirrorEvent?.(event);
      } catch (err) {
        logger.warn("mirror poll failed", { watch: watch.kind, err: String(err) });
      }
    }
  }

  async function cycle(): Promise<void> {
    try {
      await refresh();
    } catch (err) {
      logger.error("take refresh failed", { err: String(err) });
    }
    await evaluateAll();
    await pollMirror();
  }

  const aborted = new Promise<"aborted">((resolve) => abort.signal.addEventListener("abort", () => resolve("aborted"), { once: true }));
  const loop = (async () => {
    await track(cycle());
    while (!abort.signal.aborted) {
      // Race with the abort so clocks whose sleep ignores the signal (the manual test clock) cannot block stop().
      const slept = await Promise.race([clock.sleep(intervalMs, abort.signal).then(() => "slept" as const), aborted]).catch(() => "aborted" as const);
      if (slept === "aborted" || abort.signal.aborted) return;
      await track(cycle());
    }
  })();

  return {
    refresh,
    evaluateAll: () => track(evaluateAll()),
    async idle() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
    watched: () => takes,
    async stop() {
      if (stopped) return;
      stopped = true;
      abort.abort();
      unsubscribe?.();
      unsubscribe = undefined;
      await Promise.allSettled([loop, ...pending]);
    },
  };
}
