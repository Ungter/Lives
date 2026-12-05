import { describe, expect, it } from "vitest";
import { createManualClock } from "../lib/clock.js";
import { createLogger, type LogRecord } from "../lib/log.js";
import { createCron, nextDailyRun } from "./cron.js";

const HOUR = 3_600_000;
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function setup(start = 0) {
  const clock = createManualClock(start);
  const records: LogRecord[] = [];
  const logger = createLogger("cron-test", { level: "debug", sink: (r) => records.push(r) });
  return { clock, records, cron: createCron({ clock, logger, tickMs: 1_000 }) };
}

describe("nextDailyRun", () => {
  it("returns the next UTC occurrence strictly after now", () => {
    expect(nextDailyRun(0, 3)).toBe(3 * HOUR);
    expect(nextDailyRun(3 * HOUR, 3)).toBe(27 * HOUR);
    expect(nextDailyRun(5 * HOUR, 3)).toBe(27 * HOUR);
  });
});

describe("cron", () => {
  it("runs an interval job when due, not before", async () => {
    const { clock, cron } = setup();
    let runs = 0;
    cron.registerJob({ name: "a", everyMs: 10_000, run: () => void runs++ });
    cron.start();
    clock.advance(9_000);
    await cron.tick();
    expect(runs).toBe(0);
    clock.advance(1_000);
    await cron.tick();
    expect(runs).toBe(1);
    await cron.tick();
    expect(runs).toBe(1);
    clock.advance(10_000);
    await cron.tick();
    expect(runs).toBe(2);
    await cron.stop();
  });

  it("runs a daily job at its UTC hour", async () => {
    const { clock, cron } = setup(2 * HOUR);
    let runs = 0;
    cron.registerJob({ name: "nightly", dailyAtUtcHour: 3, run: () => void runs++ });
    cron.start();
    clock.set(3 * HOUR - 1);
    await cron.tick();
    expect(runs).toBe(0);
    clock.set(3 * HOUR);
    await cron.tick();
    expect(runs).toBe(1);
    clock.set(26 * HOUR);
    await cron.tick();
    expect(runs).toBe(1);
    clock.set(27 * HOUR);
    await cron.tick();
    expect(runs).toBe(2);
    await cron.stop();
  });

  it("skips a run while the previous one is still going", async () => {
    const { clock, cron, records } = setup();
    let starts = 0;
    let release!: () => void;
    cron.registerJob({
      name: "slow",
      everyMs: 1_000,
      run: () => {
        starts++;
        return new Promise<void>((resolve) => (release = resolve));
      },
    });
    cron.start();
    clock.advance(1_000);
    const first = cron.tick();
    await flush();
    clock.advance(1_000);
    await cron.tick();
    expect(starts).toBe(1);
    expect(records.some((r) => r.level === "warn" && r.msg.includes("skipped"))).toBe(true);
    release();
    await first;
    clock.advance(1_000);
    const next = cron.tick();
    await flush();
    expect(starts).toBe(2);
    release();
    await next;
    await cron.stop();
  });

  it("logs job errors instead of throwing and keeps scheduling", async () => {
    const { clock, cron, records } = setup();
    let runs = 0;
    cron.registerJob({
      name: "boom",
      everyMs: 1_000,
      run: () => {
        runs++;
        throw new Error("kaput");
      },
    });
    cron.start();
    clock.advance(1_000);
    await expect(cron.tick()).resolves.toBeUndefined();
    clock.advance(1_000);
    await cron.tick();
    expect(runs).toBe(2);
    expect(records.filter((r) => r.level === "error")).toHaveLength(2);
    await cron.stop();
  });

  it("drives itself from the clock once started and stops", async () => {
    const { clock, cron } = setup();
    let runs = 0;
    cron.registerJob({ name: "loop", everyMs: 2_000, run: () => void runs++ });
    cron.start();
    await flush();
    clock.advance(1_000);
    await flush();
    clock.advance(1_000);
    await flush();
    expect(runs).toBe(1);
    await cron.stop();
    await cron.stop();
    clock.advance(10_000);
    await flush();
    expect(runs).toBe(1);
  });

  it("validates registration", () => {
    const { cron } = setup();
    cron.registerJob({ name: "x", everyMs: 1, run: () => {} });
    expect(() => cron.registerJob({ name: "x", everyMs: 1, run: () => {} })).toThrow(/already registered/);
    expect(() => cron.registerJob({ name: "y", run: () => {} })).toThrow(/exactly one/);
    expect(() => cron.registerJob({ name: "z", everyMs: 1, dailyAtUtcHour: 1, run: () => {} })).toThrow(/exactly one/);
    expect(() => cron.registerJob({ name: "h", dailyAtUtcHour: 24, run: () => {} })).toThrow(/0-23/);
    expect(cron.jobs()).toEqual(["x"]);
  });
});
