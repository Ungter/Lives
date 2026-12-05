// Minimal job registry shared by the rule re-arm job (S4) and the nightly consolidation (S5). Lanes register jobs; dev.ts
// (`--only=cron`, and the all-in-one mode) starts the scheduler. Overlapping runs of one job are skipped, errors are logged.
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, Stoppable } from "../shared/ports.js";
import { runNightlyConsolidation } from "../memory/consolidate.js";
import type { Runtime } from "./runtime.js";

export interface CronJob {
  /** Unique name (also the log scope). */
  name: string;
  /** Run every N ms, first run N ms after start(). */
  everyMs?: number;
  /** Run once a day at this UTC hour (0-23), first run at its next occurrence. */
  dailyAtUtcHour?: number;
  run(ctx: { now: number; signal: AbortSignal }): Promise<void> | void;
}

export interface CronOptions {
  clock?: Clock;
  logger?: Logger;
  /** Scheduler resolution; default 1000 ms. */
  tickMs?: number;
}

export interface CronScheduler extends Stoppable {
  registerJob(job: CronJob): void;
  /** Names of registered jobs. */
  jobs(): string[];
  /** Starts the tick loop. Calling it twice is a no-op. */
  start(): Stoppable;
  /** Runs every due job once (the loop calls this). Resolves when the runs it started finished. */
  tick(): Promise<void>;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Next epoch ms strictly after `nowMs` at which the UTC hour starts. */
export function nextDailyRun(nowMs: number, hour: number): number {
  const dayStart = nowMs - (((nowMs % DAY_MS) + DAY_MS) % DAY_MS);
  const today = dayStart + hour * HOUR_MS;
  return today > nowMs ? today : today + DAY_MS;
}

interface Entry {
  job: CronJob;
  nextAt: number | undefined;
  running: boolean;
}

export function createCron(options: CronOptions = {}): CronScheduler {
  const clock = options.clock ?? systemClock;
  const log = options.logger ?? createLogger("cron");
  const tickMs = options.tickMs ?? 1_000;
  const entries = new Map<string, Entry>();
  const inflight = new Set<Promise<void>>();
  let started = false;
  let controller: AbortController | undefined;

  const schedule = (entry: Entry, from: number): number => {
    const { job } = entry;
    return job.everyMs !== undefined ? from + job.everyMs : nextDailyRun(from, job.dailyAtUtcHour as number);
  };

  const runEntry = (entry: Entry, now: number, signal: AbortSignal): Promise<void> => {
    entry.running = true;
    const p = (async () => {
      try {
        await entry.job.run({ now, signal });
      } catch (err) {
        log.error("job failed", { job: entry.job.name, error: err instanceof Error ? err.message : String(err) });
      } finally {
        entry.running = false;
      }
    })();
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
    return p;
  };

  const scheduler: CronScheduler = {
    registerJob(job) {
      if (entries.has(job.name)) throw new Error(`cron job "${job.name}" is already registered`);
      const periodic = job.everyMs !== undefined;
      const daily = job.dailyAtUtcHour !== undefined;
      if (periodic === daily) throw new Error(`cron job "${job.name}" needs exactly one of everyMs or dailyAtUtcHour`);
      if (periodic && !(job.everyMs! > 0)) throw new Error(`cron job "${job.name}": everyMs must be > 0`);
      if (daily && !(Number.isInteger(job.dailyAtUtcHour) && job.dailyAtUtcHour! >= 0 && job.dailyAtUtcHour! <= 23)) {
        throw new Error(`cron job "${job.name}": dailyAtUtcHour must be an integer 0-23`);
      }
      const entry: Entry = { job, nextAt: undefined, running: false };
      // Jobs registered after start() are scheduled from now.
      if (started) entry.nextAt = schedule(entry, clock.now());
      entries.set(job.name, entry);
    },
    jobs: () => [...entries.keys()],
    async tick() {
      const now = clock.now();
      const signal = controller?.signal ?? new AbortController().signal;
      const runs: Promise<void>[] = [];
      for (const entry of entries.values()) {
        entry.nextAt ??= schedule(entry, now);
        if (entry.nextAt > now) continue;
        entry.nextAt = schedule(entry, now);
        if (entry.running) {
          log.warn("job still running; run skipped", { job: entry.job.name });
          continue;
        }
        runs.push(runEntry(entry, now, signal));
      }
      await Promise.all(runs);
    },
    start() {
      if (started) return scheduler;
      started = true;
      controller = new AbortController();
      const { signal } = controller;
      const now = clock.now();
      for (const entry of entries.values()) entry.nextAt = schedule(entry, now);
      void (async () => {
        while (!signal.aborted) {
          try {
            await clock.sleep(tickMs, signal);
          } catch {
            break;
          }
          if (signal.aborted) break;
          void scheduler.tick();
        }
      })();
      return scheduler;
    },
    async stop() {
      if (!started) return;
      started = false;
      controller?.abort(); // the loop exits on its own (a manual clock's sleep ignores the signal and ends at the next advance)
      await Promise.allSettled([...inflight]);
    },
  };
  return scheduler;
}
/** Cron name of the rule schedule keeper (S4). */
export const RULE_SCHEDULE_JOB = "rule-schedule";

/**
 * Registers the rule schedule keeper (S4): every RULE_SCHEDULE_CHECK_SEC it reads each rule module's HSS schedule state from the chain,
 * re-arms or pokes the modules whose booked second passed without a re-arm (dry-run unless LIVE_TX=1), reconciles the vault against the
 * database and returns the HBAR reserve of modules whose take closed. See src/rules/schedule.ts.
 */
export function registerRuleScheduleJob(cron: CronScheduler, keeper: { pass(): Promise<unknown> }, options: { everyMs: number }): void {
  cron.registerJob({
    name: RULE_SCHEDULE_JOB,
    everyMs: options.everyMs,
    async run() {
      await keeper.pass();
    },
  });
}

/** Cron name of the nightly memory consolidation (S5). */
export const CONSOLIDATION_JOB = "memory-consolidation";

/**
 * Registers the nightly memory consolidation at CONSOLIDATION_HOUR_UTC: for every user with activity on the previous UTC day it
 * stores one diff, applies the soft changes and publishes MEMORY_DIFF (dry-run unless LIVE_TX=1). Without embeddings the memory
 * additions / updates are deferred (the row stays unapplied) and the rest still runs.
 */
export function registerConsolidationJob(cron: CronScheduler, rt: Pick<Runtime, "db" | "llm" | "hcs" | "embeddings" | "env" | "logger">): void {
  cron.registerJob({
    name: CONSOLIDATION_JOB,
    dailyAtUtcHour: rt.env.CONSOLIDATION_HOUR_UTC,
    async run({ now }) {
      // Without embeddings the profile / retirement part still runs; only the embedding-backed memory writes wait (deferMemoryWrites).
      await runNightlyConsolidation(
        { db: rt.db, llm: rt.llm, hcs: rt.hcs, ...(rt.embeddings ? { embeddings: rt.embeddings } : { deferMemoryWrites: true }), logger: rt.logger },
        now,
      );
    },
  });
}

