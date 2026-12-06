import { decodeFunctionData, getAddress, type Address, type Hex, encodeFunctionData } from "viem";
import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../config/env.js";
import type { SendResult, TxSender } from "../executor/types.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createManualClock } from "../lib/clock.js";
import type { MirrorSchedule } from "../lib/mirror.js";
import type { PolicyEngine } from "../shared/ports.js";
import type { TxRequest } from "../shared/schemas.js";
import { ruleModuleAbi } from "./abis.js";
import { createScheduleKeeper, type ScheduleKeeperDeps } from "./schedule.js";
import { createMemoryRuleStore } from "./store.js";
import { registerRuleScheduleJob } from "../services/cron.js";
import { createCron } from "../services/cron.js";
import { createPolicyEngine } from "../policy/index.js";
import { fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import { createRuleModuleDecoder } from "../services/decoders.js";
import { encodeReclaim } from "./encode.js";

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const TAKE = `0x${"ab".repeat(32)}` as Hex;
const VAULT = addr(0xa11ce);
const MODULE = addr(0x30d01e);
const OTHER_MODULE = addr(0x30d02e);
const OPERATOR = addr(0x0b0b);
const SCHEDULE_ADDR = addr(0x5c4ed00001); // a long-zero address: 0.0.<num>
const T0 = 1_800_000_000; // epoch seconds
const MIN_RESERVE = 200_000_000n;
const TINYBAR_TO_WEI = 10_000_000_000n;

type VaultState = "none" | "open" | "exited";

function fakeWorld(options: { state?: VaultState; rule?: Address | null; nextPokeAt?: number; count?: number; balance?: bigint; triggered?: boolean; gasPriceWei?: bigint } = {}) {
  const clock = createManualClock(T0 * 1000);
  const chain = {
    state: options.state ?? ("open" as VaultState),
    rule: options.rule === null ? undefined : (options.rule ?? MODULE),
    nextPokeAt: options.nextPokeAt ?? 0,
    count: options.count ?? 0,
    schedule: options.count ? SCHEDULE_ADDR : addr(0),
    balance: options.balance ?? 10n * MIN_RESERVE, // tinybars
    triggered: options.triggered ?? false,
    sent: [] as { tx: TxRequest; gas: number }[],
    failSend: undefined as undefined | "revert" | "throw",
    noBookingOnSend: false,
    /** nextPokeAt reads that still show the state before a settled booking (the mirror node trails consensus). */
    lag: 0,
    stale: 0,
  };
  const nowSec = () => Math.floor(clock.now() / 1000);
  const rpc = {
    ...(options.gasPriceWei !== undefined ? { getGasPrice: async () => options.gasPriceWei! } : {}),
    async getBalance({ address }: { address: Address }) {
      return address.toLowerCase() === MODULE.toLowerCase() ? chain.balance * TINYBAR_TO_WEI : 0n;
    },
    async readContract(request: { address: Address; abi: unknown; functionName: string; args?: readonly unknown[] }) {
      const target = request.address.toLowerCase();
      if (target === VAULT.toLowerCase() && request.functionName === "takeInfo") {
        const status = chain.state === "none" ? 0 : chain.state === "open" ? 1 : 2;
        return [status, chain.rule ?? addr(0), 1_700_000_000n, 1000n * 10n ** 18n, true, 0, 1n];
      }
      if (target === MODULE.toLowerCase()) {
        switch (request.functionName) {
          case "nextPokeAt":
            if (chain.lag > 0) {
              chain.lag--;
              return BigInt(chain.stale);
            }
            return BigInt(chain.nextPokeAt);
          case "schedule":
            return chain.schedule;
          case "scheduleCount":
            return chain.count;
          case "MIN_RESERVE":
            return MIN_RESERVE;
          case "POKE_GAS_LIMIT":
            return 4_000_000n;
        }
      }
      throw new Error(`unexpected read ${target}:${request.functionName}`);
    },
  };
  const sender: TxSender = {
    accountId: "0.0.1001",
    newTransactionId: () => `0.0.1001@${chain.sent.length + 1}.000000001`,
    async sendEvm(tx, o): Promise<SendResult> {
      chain.sent.push({ tx, gas: o.gas });
      const base = { txId: o.transactionId, balanceChanges: [] };
      if (chain.failSend === "throw") throw new Error("connection lost");
      if (chain.failSend === "revert") return { ...base, success: false, status: "CONTRACT_REVERT_EXECUTED" };
      const fn = decodeFunctionData({ abi: ruleModuleAbi, data: tx.calldata as Hex }).functionName;
      if (fn === "arm" || fn === "poke") {
        if (fn === "poke" && chain.triggered) chain.state = "exited"; // the poke exits and does not re-arm
        else if (!chain.noBookingOnSend) {
          chain.stale = chain.nextPokeAt;
          chain.nextPokeAt = nowSec() + 900;
          chain.count += 1;
          chain.schedule = SCHEDULE_ADDR;
        }
      } else if (fn === "reclaim") chain.balance = 0n;
      return { ...base, success: true, status: "SUCCESS" };
    },
    async sendNative() {
      throw new Error("not used");
    },
    async lookup() {
      return undefined;
    },
  };
  return { clock, chain, rpc, sender, nowSec };
}

function setup(
  options: Parameters<typeof fakeWorld>[0] & { live?: boolean; policy?: PolicyEngine; scheduleLookup?: ScheduleKeeperDeps["scheduleLookup"]; takeStatus?: string; graceSec?: number; mirror?: ScheduleKeeperDeps["mirror"]; knownModules?: Set<string> } = {},
) {
  const world = fakeWorld(options);
  const store = createMemoryRuleStore();
  void store.upsertModule({ address: MODULE, takeId: TAKE, codehash: `0x${"11".repeat(32)}`, templateId: "rule-module-v2" });
  if (options.takeStatus) store.takeStatus.set(TAKE, options.takeStatus);
  const hcs = createMockHcsPublisher();
  const keeper = createScheduleKeeper({
    env: parseEnv({ LIVE_TX: options.live ? "1" : "0" }),
    network: "testnet",
    vault: VAULT,
    rpc: world.rpc as never,
    store,
    clock: world.clock,
    sender: world.sender,
    from: OPERATOR,
    hcs,
    graceSec: options.graceSec ?? 120,
    readRetry: { delayMs: 0 },
    ...(options.policy ? { policy: options.policy } : {}),
    ...(options.scheduleLookup ? { scheduleLookup: options.scheduleLookup } : {}),
    ...(options.mirror ? { mirror: options.mirror } : {}),
      ...(options.knownModules ? { knownModules: options.knownModules } : {}),
  });
  return { ...world, store, hcs, keeper };
}

const row = (t: ReturnType<typeof setup>) => t.store.schedules.get(MODULE.toLowerCase());

describe("rule schedule keeper: recovering a schedule that never fired", () => {
  it("a module that was never armed is armed (live), recorded, and announced with SCHEDULE_ARMED", async () => {
    const t = setup({ live: true });
    const pass = await t.keeper.pass();
    expect(pass.recovered).toEqual([{ takeId: TAKE, module: MODULE, action: "arm", dryRun: false, txId: expect.any(String) }]);
    expect(t.chain.sent).toHaveLength(1);
    expect(t.chain.sent[0]!.tx).toMatchObject({ target: MODULE, value: "0" });
    expect(decodeFunctionData({ abi: ruleModuleAbi, data: t.chain.sent[0]!.tx.calldata as Hex }).functionName).toBe("arm");
    expect(row(t)).toMatchObject({ scheduleNext: (T0 + 900) * 1000, scheduleAddress: SCHEDULE_ADDR.toLowerCase(), scheduleCount: 1, publishedCount: 1, scheduleStatus: "pending" });
    const [armed] = t.hcs.ofType("SCHEDULE_ARMED");
    expect(armed).toMatchObject({ takeId: TAKE, body: { jobName: "rule-schedule", trigger: "rule", ruleModule: MODULE, expirySecond: T0 + 900, bookings: 1, how: "arm" } });
    // a second pass has nothing to do
    const again = await t.keeper.pass();
    expect(again.recovered).toEqual([]);
    expect(t.chain.sent).toHaveLength(1);
    expect(t.hcs.ofType("SCHEDULE_ARMED")).toHaveLength(1);
  });

  it("dry run (LIVE_TX unset): reports what it would do and sends nothing", async () => {
    const t = setup({ live: false });
    const pass = await t.keeper.pass();
    expect(pass.recovered).toEqual([{ takeId: TAKE, module: MODULE, action: "arm", dryRun: true }]);
    expect(t.chain.sent).toEqual([]);
  });

  it("a missed schedule is poked once it is past the grace, not before", async () => {
    const t = setup({ live: true, nextPokeAt: T0 + 100, count: 1, graceSec: 120 });
    t.clock.set((T0 + 100 + 120) * 1000); // exactly at the end of the grace: not missed yet
    expect((await t.keeper.pass()).recovered).toEqual([]);
    expect(row(t)).toMatchObject({ scheduleStatus: "pending" });
    t.clock.advance(1_000);
    const pass = await t.keeper.pass();
    expect(pass.recovered).toEqual([{ takeId: TAKE, module: MODULE, action: "poke", dryRun: false, txId: expect.any(String) }]);
    expect(decodeFunctionData({ abi: ruleModuleAbi, data: t.chain.sent[0]!.tx.calldata as Hex }).functionName).toBe("poke");
    expect(t.chain.nextPokeAt).toBe(t.nowSec() + 900); // the poke re-booked
    expect(row(t)).toMatchObject({ scheduleStatus: "pending", scheduleCount: 2, publishedCount: 2 });
    expect(row(t)?.lastPokeAt).toBe(t.clock.now());
    expect(t.hcs.ofType("SCHEDULE_ARMED").at(-1)).toMatchObject({ body: { how: "poke", bookings: 2 } });
  });

  it("a poke that finds the rule fired exits the take and tells the store", async () => {
    const t = setup({ live: true, nextPokeAt: T0, count: 1, triggered: true });
    const markTriggered = vi.spyOn(t.store, "markTriggered");
    t.clock.set((T0 + 1000) * 1000);
    const pass = await t.keeper.pass();
    expect(pass.recovered).toEqual([{ takeId: TAKE, module: MODULE, action: "poke", dryRun: false, txId: expect.any(String) }]);
    expect(t.chain.state).toBe("exited");
    expect(markTriggered).toHaveBeenCalledWith(TAKE);
    expect(row(t)).toMatchObject({ scheduleStatus: "exited" });
    expect(t.hcs.ofType("SCHEDULE_ARMED")).toHaveLength(1); // the one observed booking; a fired rule books nothing new
  });

  it("does not stack: a booked second still ahead is left alone", async () => {
    const t = setup({ live: true, nextPokeAt: T0 + 500, count: 1 });
    const pass = await t.keeper.pass();
    expect(pass.recovered).toEqual([]);
    expect(t.chain.sent).toEqual([]);
    expect(row(t)).toMatchObject({ scheduleNext: (T0 + 500) * 1000, scheduleStatus: "pending" });
  });

  it("publishes a SCHEDULE_ARMED for the module's own re-arms, once per new booking", async () => {
    const t = setup({ live: true, nextPokeAt: T0 + 500, count: 3 });
    await t.keeper.pass();
    expect(t.hcs.ofType("SCHEDULE_ARMED")).toHaveLength(1);
    expect(t.hcs.ofType("SCHEDULE_ARMED")[0]).toMatchObject({ body: { how: "observed", bookings: 3 } });
    await t.keeper.pass();
    expect(t.hcs.ofType("SCHEDULE_ARMED")).toHaveLength(1);
    t.chain.count = 4; // the module re-armed by itself
    await t.keeper.pass();
    expect(t.hcs.ofType("SCHEDULE_ARMED")).toHaveLength(2);
  });

  it("an unfunded module is reported, not poked", async () => {
    const t = setup({ live: true, balance: MIN_RESERVE - 1n });
    const pass = await t.keeper.pass();
    expect(pass.recovered).toEqual([]);
    expect(pass.failed).toEqual([{ takeId: TAKE, error: expect.stringContaining("send HBAR") }]);
    expect(pass.discrepancies.map((d) => d.kind)).toContain("module_underfunded");
    expect(t.chain.sent).toEqual([]);
  });

  it("a reserve above MIN_RESERVE that cannot pay the scheduled poke's gas limit up front is flagged", async () => {
    // 4.96 HBAR, 1810 gwei: 4M gas costs 7.24 HBAR (the testnet schedule failed with INSUFFICIENT_PAYER_BALANCE)
    const t = setup({ balance: 496_360_480n, gasPriceWei: 1_810_000_000_000n, nextPokeAt: T0 + 500, count: 1 });
    const pass = await t.keeper.pass();
    const flagged = pass.discrepancies.find((d) => d.kind === "module_underfunded");
    expect(flagged?.detail).toMatch(/needs 724000000 up front.*INSUFFICIENT_PAYER_BALANCE/);
    const funded = setup({ balance: 800_000_000n, gasPriceWei: 1_810_000_000_000n, nextPokeAt: T0 + 500, count: 1 });
    expect((await funded.keeper.pass()).discrepancies.map((d) => d.kind)).not.toContain("module_underfunded");
  });

  it("a call that books nothing (HSS full, take exited meanwhile) is a failure, not a success", async () => {
    const t = setup({ live: true });
    t.chain.noBookingOnSend = true;
    const pass = await t.keeper.pass();
    expect(pass.recovered).toEqual([]);
    expect(pass.failed[0]?.error).toContain("did not book");
  });

  it("a booking the relay does not show yet is re-read until it does", async () => {
    const t = setup({ live: true });
    const sendEvm = t.sender.sendEvm.bind(t.sender);
    t.sender.sendEvm = async (tx, o) => {
      const r = await sendEvm(tx, o);
      t.chain.lag = 3;
      return r;
    };
    const armed = await t.keeper.arm(TAKE);
    expect(armed.status).toBe("armed");
    expect(armed.nextPokeAt).toBe(t.nowSec() + 900);
  });

  it("send failures are reported per module and never throw out of the pass", async () => {
    const reverted = setup({ live: true });
    reverted.chain.failSend = "revert";
    expect((await reverted.keeper.pass()).failed).toEqual([{ takeId: TAKE, error: "transaction CONTRACT_REVERT_EXECUTED" }]);
    const thrown = setup({ live: true });
    thrown.chain.failSend = "throw";
    expect((await thrown.keeper.pass()).failed[0]?.error).toContain("outcome unknown");
  });

  it("the policy engine gates the recovery: a denied call is not sent", async () => {
    const evaluate = vi.fn(async () => ({ outcome: "deny" as const, reasons: [{ rule: "paused", message: "agent paused" }] }));
    const t = setup({ live: true, policy: { evaluate } as unknown as PolicyEngine });
    const pass = await t.keeper.pass();
    expect(evaluate).toHaveBeenCalledWith("postCore", expect.objectContaining({ takeId: TAKE, venue: "vault", params: { exit: true } }));
    expect(pass.failed[0]?.error).toContain("policy deny");
    expect(t.chain.sent).toEqual([]);
  });

  it("simulates before sending and sizes gas from the estimate", async () => {
    const callContract = vi.fn(async () => ({ ok: true as const, result: "0x", gasEstimate: 400_000n }));
    const t = setup({ live: true, mirror: { callContract } });
    await t.keeper.pass();
    expect(callContract).toHaveBeenCalledWith(expect.objectContaining({ from: OPERATOR, to: MODULE, estimate: true }));
    expect(t.chain.sent[0]!.gas).toBe(500_000);
    const failing = setup({ live: true, mirror: { callContract: async () => ({ ok: false as const, error: "CONTRACT_REVERT_EXECUTED", detail: "TakeStillOpen" }) } });
    const pass = await failing.keeper.pass();
    expect(pass.failed[0]?.error).toContain("TakeStillOpen");
    expect(failing.chain.sent).toEqual([]);
  });
});

describe("rule schedule keeper: vault against the database", () => {
  it("logs a take the vault closed while the database still has it open, and returns the reserve", async () => {
    const t = setup({ live: true, state: "exited", takeStatus: "open", nextPokeAt: T0 + 50, count: 2 });
    const pass = await t.keeper.pass();
    expect(pass.discrepancies).toEqual([{ takeId: TAKE, module: MODULE, kind: "take_closed_on_vault", detail: expect.stringContaining("exited") }]);
    expect(pass.reclaimed).toEqual([{ takeId: TAKE, module: MODULE, dryRun: false, txId: expect.any(String) }]);
    expect(decodeFunctionData({ abi: ruleModuleAbi, data: t.chain.sent[0]!.tx.calldata as Hex }).functionName).toBe("reclaim");
    expect(row(t)).toMatchObject({ scheduleStatus: "closed" });
    // the database still says open, so the module stays on the list, but the reserve is not reclaimed twice
    const again = await t.keeper.pass();
    expect(again.reclaimed).toEqual([]);
    expect(t.chain.sent).toHaveLength(1);
  });

  it("once the database agrees the take is closed and the reserve is back, the module drops off the list", async () => {
    const t = setup({ live: true, state: "exited", takeStatus: "closed" });
    expect((await t.keeper.pass()).reclaimed).toHaveLength(1);
    expect((await t.keeper.pass()).checked).toBe(0);
  });

  it("logs a take the database closed while the vault still has it open", async () => {
    const t = setup({ live: false, takeStatus: "closed", nextPokeAt: T0 + 500, count: 1 });
    expect((await t.keeper.pass()).discrepancies.map((d) => d.kind)).toEqual(["take_open_on_vault"]);
  });

  it("logs a take the vault does not know", async () => {
    const t = setup({ live: false, state: "none", takeStatus: "open" });
    expect((await t.keeper.pass()).discrepancies.map((d) => d.kind)).toEqual(["take_unknown_on_vault"]);
  });

  it("logs a missing or different registered module", async () => {
    const none = setup({ live: false, rule: null, nextPokeAt: T0 + 500, count: 1 });
    expect((await none.keeper.pass()).discrepancies).toEqual([{ takeId: TAKE, module: MODULE, kind: "module_not_registered", detail: expect.stringContaining("no rule module") }]);
    const other = setup({ live: false, rule: OTHER_MODULE, nextPokeAt: T0 + 500, count: 1 });
    expect((await other.keeper.pass()).discrepancies.map((d) => d.kind)).toEqual(["different_module_registered"]);
  });

  it("a dry run reports the reclaim without sending it", async () => {
    const t = setup({ live: false, state: "exited", takeStatus: "closed" });
    const pass = await t.keeper.pass();
    expect(pass.reclaimed).toEqual([{ takeId: TAKE, module: MODULE, dryRun: true }]);
    expect(t.chain.sent).toEqual([]);
  });

  it("a closed take whose module holds nothing is just marked closed", async () => {
    const t = setup({ live: true, state: "exited", takeStatus: "closed", balance: 0n });
    const pass = await t.keeper.pass();
    expect(pass.reclaimed).toEqual([]);
    expect(row(t)).toMatchObject({ scheduleStatus: "closed" });
  });
});

describe("rule schedule keeper: the mirror node's view of the schedule", () => {
  const lookup = (found: Partial<MirrorSchedule> | undefined): ScheduleKeeperDeps["scheduleLookup"] =>
    vi.fn(async (id: string) => (found ? ({ schedule_id: id, ...found } as MirrorSchedule) : undefined));

  it("asks for the schedule by its Hedera id and flags one that is due, unexecuted and still pending", async () => {
    const scheduleLookup = lookup({ executed_timestamp: null, deleted: false });
    const t = setup({ live: false, nextPokeAt: T0 + 10, count: 1, scheduleLookup });
    t.clock.set((T0 + 1000) * 1000);
    const pass = await t.keeper.pass();
    expect(scheduleLookup).toHaveBeenCalledWith("0.0.396459245569"); // 0x5c4ed00001
    expect(pass.discrepancies.map((d) => d.kind)).toContain("schedule_not_executed");
    expect(pass.recovered).toHaveLength(1);
  });

  it("an executed schedule is not a discrepancy even when the module has not re-armed yet", async () => {
    const t = setup({ live: false, nextPokeAt: T0 + 10, count: 1, scheduleLookup: lookup({ executed_timestamp: "1800000011.000000001" }) });
    t.clock.set((T0 + 1000) * 1000);
    expect((await t.keeper.pass()).discrepancies.map((d) => d.kind)).not.toContain("schedule_not_executed");
  });

  it("a mirror outage does not stop the pass", async () => {
    const t = setup({ live: false, nextPokeAt: T0 + 10, count: 1, scheduleLookup: vi.fn(async () => Promise.reject(new Error("mirror down"))) });
    t.clock.set((T0 + 1000) * 1000);
    expect((await t.keeper.pass()).recovered).toHaveLength(1);
  });
});

describe("RuleScheduleKeeper.arm", () => {
  it("reports why it did not book", async () => {
    expect((await setup({ rule: null }).keeper.arm(TAKE)).status).toBe("no_module");
    expect((await setup({ state: "exited" }).keeper.arm(TAKE)).status).toBe("not_open");
    expect((await setup({ nextPokeAt: T0 + 500, count: 1 }).keeper.arm(TAKE)).status).toBe("pending");
    expect((await setup({ balance: 5n }).keeper.arm(TAKE)).status).toBe("underfunded");
    expect((await setup({ live: false }).keeper.arm(TAKE)).status).toBe("dry_run");
  });

  it("books the first wake-up when live", async () => {
    const t = setup({ live: true });
    const r = await t.keeper.arm(TAKE);
    expect(r).toMatchObject({ status: "armed", module: MODULE, nextPokeAt: T0 + 900, dryRun: false });
    expect(t.chain.sent).toHaveLength(1);
  });

  it("dryRun: true forces a dry run even with LIVE_TX=1", async () => {
    const t = setup({ live: true });
    expect((await t.keeper.arm(TAKE, { dryRun: true })).status).toBe("dry_run");
    expect(t.chain.sent).toEqual([]);
  });
});

describe("cron registration", () => {
  it("runs the keeper pass at the configured interval", async () => {
    const clock = createManualClock(0);
    const cron = createCron({ clock });
    const pass = vi.fn(async () => ({}));
    registerRuleScheduleJob(cron, { pass }, { everyMs: 120_000 });
    expect(cron.jobs()).toContain("rule-schedule");
    cron.start();
    await cron.tick();
    expect(pass).not.toHaveBeenCalled();
    clock.advance(120_000);
    await cron.tick();
    expect(pass).toHaveBeenCalledTimes(1);
    await cron.stop();
  });
});

describe("rule schedule keeper: reclaim is policy-gated and simulated", () => {
  const closed = { state: "exited" as const, takeStatus: "closed" };
  const realEngine = (known: Set<string>) =>
    createPolicyEngine({
      network: "testnet",
      profile: testProfile(),
      prices: fakePrices(createManualClock(T0 * 1000)),
      catalog: fixtureCatalog("testnet"),
      clock: createManualClock(T0 * 1000),
      allowedContracts: [VAULT],
      decoders: [createRuleModuleDecoder(known)],
    });

  it("a denied policy blocks the reclaim: nothing is sent, nothing is reported as reclaimed", async () => {
    const evaluate = vi.fn(async () => ({ outcome: "deny" as const, reasons: [{ rule: "paused", message: "agent paused" }] }));
    const t = setup({ live: true, ...closed, policy: { evaluate } as unknown as PolicyEngine });
    const pass = await t.keeper.pass();
    expect(evaluate).toHaveBeenCalledWith("postCore", expect.objectContaining({ takeId: TAKE, tx: expect.objectContaining({ target: MODULE }) }));
    expect(pass.failed[0]?.error).toContain("reclaim: policy deny");
    expect(pass.reclaimed).toEqual([]);
    expect(t.chain.sent).toEqual([]);
  });

  it("needs_approval also blocks the reclaim", async () => {
    const evaluate = vi.fn(async () => ({ outcome: "needs_approval" as const, reasons: [{ rule: "unknown_selector", message: "approval required" }] }));
    const t = setup({ live: true, ...closed, policy: { evaluate } as unknown as PolicyEngine });
    const pass = await t.keeper.pass();
    expect(pass.failed[0]?.error).toContain("policy needs_approval");
    expect(t.chain.sent).toEqual([]);
  });

  it("a dry run is gated too and never sends", async () => {
    const evaluate = vi.fn(async () => ({ outcome: "allow" as const, reasons: [] }));
    const t = setup({ live: false, ...closed, policy: { evaluate } as unknown as PolicyEngine });
    const pass = await t.keeper.pass();
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(pass.reclaimed).toEqual([{ takeId: TAKE, module: MODULE, dryRun: true }]);
    expect(t.chain.sent).toEqual([]);
    const denied = setup({ live: false, ...closed, policy: { evaluate: async () => ({ outcome: "deny", reasons: [] }) } as unknown as PolicyEngine });
    expect((await denied.keeper.pass()).reclaimed).toEqual([]);
  });

  it("simulates the reclaim before sending, sizes gas from it, and a failed simulation sends nothing", async () => {
    const callContract = vi.fn(async () => ({ ok: true as const, result: "0x", gasEstimate: 300_000n }));
    const t = setup({ live: true, ...closed, mirror: { callContract } });
    await t.keeper.pass();
    expect(callContract).toHaveBeenCalledWith(expect.objectContaining({ from: OPERATOR, to: MODULE, estimate: true }));
    expect(t.chain.sent[0]!.gas).toBe(375_000);
    const failing = setup({ live: true, ...closed, mirror: { callContract: async () => ({ ok: false as const, error: "CONTRACT_REVERT_EXECUTED", detail: "TakeStillOpen" }) } });
    const pass = await failing.keeper.pass();
    expect(pass.failed[0]?.error).toContain("TakeStillOpen");
    expect(pass.reclaimed).toEqual([]);
    expect(failing.chain.sent).toEqual([]);
  });

  it("the real engine decodes the module call: allowed once the module is registered, not before", async () => {
    const known = new Set<string>();
    const engine = realEngine(known);
    const ctx = { network: "testnet" as const, phase: "monitor" as const, takeId: TAKE, venue: "vault" as const, action: "reclaimReserve", tx: { target: MODULE, calldata: encodeReclaim(), value: "0" }, usdValue: 0, actor: "agent" as const, params: {} };
    expect((await engine.evaluate("postCore", ctx)).outcome).not.toBe("allow");
    known.add(MODULE.toLowerCase());
    expect((await engine.evaluate("postCore", ctx)).outcome).toBe("allow");
    expect(createRuleModuleDecoder(known)(MODULE, encodeFunctionData({ abi: ruleModuleAbi, functionName: "check" }))).toBeUndefined();
  });

  it("end to end with the real engine: the keeper registers its module and the reclaim goes out", async () => {
    const known = new Set<string>();
    const t = setup({ live: true, ...closed, policy: realEngine(known), knownModules: known });
    const pass = await t.keeper.pass();
    expect(pass.reclaimed).toHaveLength(1);
    expect(t.chain.sent).toHaveLength(1);
    expect(known.has(MODULE.toLowerCase())).toBe(true);
  });
});

