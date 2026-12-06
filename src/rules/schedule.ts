// The off-chain half of the rule modules' HSS self-scheduling (S4, PROPOSAL 6.9). On-chain, a module books its own `poke()` through the
// Hedera Schedule Service (contracts/src/rules/RuleSchedule.sol); this keeper is the backstop that makes that robust:
//
//   - reads every module's schedule state (`nextPokeAt`, `schedule`, `scheduleCount`, HBAR reserve) and mirrors it into `rule_modules`
//     (`schedule_next`, `schedule_address`, `schedule_count`, ...);
//   - detects a missed schedule (now > nextPokeAt + grace, or a module that was never armed) and recovers it: `arm()` for a module that was
//     never armed, `poke()` for a missed one (a poke re-evaluates the rule, exits when it fired, otherwise re-books). Both are permissionless
//     calls that move no funds; they are policy-gated like the keeper's pokes, dry-run unless LIVE_TX=1, and sent only with a sender;
//   - reconciles the vault against the database (take status, which module is registered) and logs the discrepancies it finds;
//   - once a take is no longer open, calls `reclaim()` so the module's HBAR reserve returns to the vault;
//   - publishes a SCHEDULE_ARMED envelope for every booking it observes (the module's own re-arms included, one per pass at most) and
//     for every recovery it performs;
//   - looks each pending schedule up on the mirror node (GET /api/v1/schedules/{id}) to tell "executed", "deleted" and "never ran" apart.
import { getAddress, type Address, type Hex } from "viem";
import type { Env } from "../config/env.js";
import type { SendResult, TxSender } from "../executor/types.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { MirrorClient, MirrorSchedule } from "../lib/mirror.js";
import { evmAddressToHederaId, weibarToTinybar, type HederaPublicClient } from "../lib/rpc.js";
import type { Clock, HcsPublisher, PolicyEngine } from "../shared/ports.js";
import type { Network, TxRequest } from "../shared/schemas.js";
import { createVaultClient, type VaultClient, type VaultTake } from "../vault/client.js";
import { encodeExit } from "../vault/encode.js";
import { ruleModuleAbi } from "./abis.js";
import { encodeArm, encodePoke, encodeReclaim } from "./encode.js";
import { RULE_REASON } from "./spec.js";
import type { RuleScheduleRow, RuleStore } from "./store.js";

export const SCHEDULE_JOB = "rule-schedule";
const GAS_CAP = 15_000_000;
const GAS_MARGIN_PERCENT = 125n;
const FALLBACK_GAS = { arm: 1_500_000, poke: 4_000_000, reclaim: 600_000 } as const;
const ZERO = "0x0000000000000000000000000000000000000000";

/** `exited`: the call was a `poke()` that found the rule fired and exited the take (a fired rule does not re-arm). */
export type ArmStatus = "armed" | "exited" | "dry_run" | "pending" | "not_open" | "no_module" | "underfunded" | "failed";

export interface ArmResult {
  takeId: string;
  status: ArmStatus;
  dryRun: boolean;
  module?: Address;
  txId?: string;
  /** The second (epoch s) the module has its next poke booked for, after the call. */
  nextPokeAt?: number;
  /** The module's own check interval (seconds, `pokeInterval()`), when readable. */
  pokeInterval?: number;
  detail?: string;
}

export type DiscrepancyKind =
  | "module_not_registered"
  | "different_module_registered"
  | "take_closed_on_vault"
  | "take_open_on_vault"
  | "take_unknown_on_vault"
  | "module_underfunded"
  | "schedule_not_executed";

export interface Discrepancy {
  takeId: string;
  module: string;
  kind: DiscrepancyKind;
  detail: string;
}

export interface SchedulePass {
  checked: number;
  /** Modules armed or poked to recover a missed (or never booked) schedule; in a dry run, the ones that would be. */
  recovered: { takeId: string; module: string; action: "arm" | "poke"; dryRun: boolean; txId?: string }[];
  reclaimed: { takeId: string; module: string; dryRun: boolean; txId?: string }[];
  published: number;
  discrepancies: Discrepancy[];
  failed: { takeId: string; error: string }[];
}

export interface ScheduleKeeperDeps {
  env: Env;
  network: Network;
  /** The TakeVault the takes live on. */
  vault: Address;
  /** `getGasPrice`, when present, prices the scheduled poke's gas limit against the module's reserve (module_underfunded). */
  rpc: Pick<HederaPublicClient, "readContract" | "getBalance"> & Partial<Pick<HederaPublicClient, "getGasPrice">>;
  store: RuleStore;
  clock?: Clock;
  /** Used only when LIVE_TX=1 and the call is not a dry run. */
  sender?: TxSender;
  /** EVM address simulations run from (the operator account). */
  from?: string;
  policy?: PolicyEngine;
  /** Lowercase module addresses the engine's rule-module decoder answers for (createRuleModuleDecoder); the keeper adds the module it is about to call. */
  knownModules?: Set<string>;
  /** Simulation before a send (read-only). Optional. */
  mirror?: Pick<MirrorClient, "callContract">;
  /** GET /api/v1/schedules/{id}; wire `getMirrorSchedule(mirror.baseUrl, id)`. Optional. */
  scheduleLookup?: (scheduleId: string) => Promise<MirrorSchedule | undefined>;
  hcs?: Pick<HcsPublisher, "publish">;
  logger?: Logger;
  /** Seconds past `nextPokeAt` before a schedule counts as missed (default RULE_SCHEDULE_GRACE_SEC). */
  graceSec?: number;
  /** Read-back after a live send (the JSON-RPC relay reads from the mirror node, which trails consensus). Default 8 attempts, 2 s apart. */
  readRetry?: { attempts?: number; delayMs?: number };
}

export interface ScheduleKeeper {
  /** One pass over every module that still needs looking at. Never throws for one module's failure. Dry unless LIVE_TX=1 and `dryRun !== true`. */
  pass(options?: { dryRun?: boolean }): Promise<SchedulePass>;
  /** Books the module's next wake-up when the take is open and none is pending (the install step and the recovery of a never-armed module). */
  arm(takeId: string, options?: { dryRun?: boolean }): Promise<ArmResult>;
}

interface ModuleState {
  nextPokeAt: number;
  schedule: Address;
  count: number;
  balanceTinybar: bigint;
  minReserve: bigint;
  /** POKE_GAS_LIMIT at today's gas price (tinybars): what the module must hold for its scheduled poke to run. Unset without getGasPrice. */
  executionReserve?: bigint;
  /** Seconds between the module's scheduled checks (per take since the interval became a module parameter); unset when unreadable. */
  pokeInterval?: number;
}

export function createScheduleKeeper(deps: ScheduleKeeperDeps): ScheduleKeeper {
  const { env, network, store } = deps;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("rule-schedule");
  const vault: VaultClient = createVaultClient({ env, network, rpc: deps.rpc as HederaPublicClient, address: deps.vault });
  const vaultAddress = getAddress(deps.vault);
  const graceMs = (deps.graceSec ?? env.RULE_SCHEDULE_GRACE_SEC) * 1000;
  const readRetry = { attempts: 8, delayMs: 2_000, ...deps.readRetry };

  const isLive = (options: { dryRun?: boolean }): boolean => env.LIVE_TX && options.dryRun !== true && deps.sender !== undefined;

  async function readState(module: Address): Promise<ModuleState> {
    const read = <T>(functionName: string): Promise<T> => deps.rpc.readContract({ address: module, abi: ruleModuleAbi, functionName } as never) as Promise<T>;
    const [nextPokeAt, schedule, count, minReserve, balanceWei] = await Promise.all([
      read<bigint>("nextPokeAt"),
      read<string>("schedule"),
      read<number | bigint>("scheduleCount"),
      read<bigint>("MIN_RESERVE"),
      deps.rpc.getBalance({ address: module }),
    ]);
    const state: ModuleState = { nextPokeAt: Number(nextPokeAt), schedule: getAddress(schedule), count: Number(count), minReserve, balanceTinybar: weibarToTinybar(balanceWei, { exact: false }) };
    try {
      state.pokeInterval = Number(await read<number | bigint>("pokeInterval"));
    } catch {
      // a module built before the interval was a parameter (or a reader that does not know it)
    }
    if (deps.rpc.getGasPrice) {
      try {
        const [gasLimit, gasPriceWei] = await Promise.all([read<bigint>("POKE_GAS_LIMIT"), deps.rpc.getGasPrice()]);
        state.executionReserve = BigInt(gasLimit) * weibarToTinybar(gasPriceWei, { exact: false });
      } catch (err) {
        logger.debug("gas price unavailable: the reserve check uses MIN_RESERVE only", { module, error: String(err) });
      }
    }
    return state;
  }

  /** The module's effect when its poke runs is `vault.exit`: gate that (risk reducing), like the keeper's pokes. */
  async function gate(takeId: string, action: string): Promise<string | undefined> {
    if (!deps.policy) return undefined;
    const effect: TxRequest = { target: vaultAddress, calldata: encodeExit(takeId as Hex, RULE_REASON.timeAfter), value: "0" };
    const decision = await deps.policy.evaluate("postCore", {
      network,
      phase: "monitor",
      takeId,
      venue: "vault",
      action,
      tx: effect,
      usdValue: 0,
      actor: "agent",
      params: { exit: true },
    });
    if (decision.outcome === "allow") return undefined;
    const reasons = decision.reasons.map((r) => `${r.rule}: ${r.message}`).join("; ");
    return `policy ${decision.outcome}${reasons ? `: ${reasons}` : ""}`;
  }

  /** Gate a call on the module itself (reclaim): the engine decodes it with the module decoder, which knows only the modules in `knownModules`. */
  async function gateModuleCall(takeId: string, module: Address, action: string, tx: TxRequest): Promise<string | undefined> {
    if (!deps.policy) return undefined;
    deps.knownModules?.add(module.toLowerCase());
    const decision = await deps.policy.evaluate("postCore", { network, phase: "monitor", takeId, venue: "vault", action, tx, usdValue: 0, actor: "agent", params: {} });
    if (decision.outcome === "allow") return undefined;
    const reasons = decision.reasons.map((r) => `${r.rule}: ${r.message}`).join("; ");
    return `policy ${decision.outcome}${reasons ? `: ${reasons}` : ""}`;
  }

  async function simulate(tx: TxRequest): Promise<{ ok: boolean; gas?: number; error?: string }> {
    if (!deps.mirror) return { ok: true };
    try {
      const sim = await deps.mirror.callContract({ ...(deps.from ? { from: deps.from } : {}), to: tx.target, data: tx.calldata, estimate: true, gas: GAS_CAP });
      if (!sim.ok) return { ok: false, error: `simulation failed: ${sim.error}${sim.detail ? ` (${sim.detail})` : ""}` };
      return { ok: true, ...(sim.gasEstimate ? { gas: Number(((sim.gasEstimate as bigint) * GAS_MARGIN_PERCENT) / 100n) } : {}) };
    } catch (err) {
      return { ok: false, error: `simulation failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  async function send(tx: TxRequest, fallbackGas: number, gas?: number): Promise<SendResult> {
    const sender = deps.sender!;
    return sender.sendEvm(tx, { gas: Math.min(gas ?? fallbackGas, GAS_CAP), transactionId: sender.newTransactionId() });
  }

  /** SCHEDULE_ARMED (agent-level HCS record of a self-booked wake-up). A publish failure is logged and does not fail the pass. */
  async function publishArmed(row: { takeId: string; address: string }, state: ModuleState, how: "observed" | "arm" | "poke"): Promise<boolean> {
    if (!deps.hcs) return false;
    try {
      const envelope = buildEnvelope({
        type: "SCHEDULE_ARMED",
        takeId: row.takeId,
        body: {
          jobName: SCHEDULE_JOB,
          trigger: "rule",
          ruleModule: row.address,
          expirySecond: state.nextPokeAt,
          scheduleAddress: state.schedule,
          bookings: state.count,
          how,
        },
      });
      await deps.hcs.publish(envelope);
      return true;
    } catch (err) {
      logger.warn("SCHEDULE_ARMED publish failed", { takeId: row.takeId, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  async function mirrorStatus(state: ModuleState): Promise<"executed" | "deleted" | "pending" | "unknown" | undefined> {
    if (!deps.scheduleLookup || state.schedule === ZERO) return undefined;
    try {
      const found = await deps.scheduleLookup(evmAddressToHederaId(state.schedule));
      if (!found) return "unknown";
      if (found.deleted) return "deleted";
      return found.executed_timestamp ? "executed" : "pending";
    } catch (err) {
      logger.warn("schedule lookup failed", { schedule: state.schedule, error: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  }

  async function arm(takeId: string, options: { dryRun?: boolean } = {}): Promise<ArmResult> {
    const live = isLive(options);
    const base: ArmResult = { takeId, status: "pending", dryRun: !live };
    const take = await vault.take(takeId).catch((): VaultTake | undefined => undefined);
    if (!take?.rule) return { ...base, status: "no_module" };
    const module = getAddress(take.rule);
    if (take.state !== "open") return { ...base, status: "not_open", module };
    const state = await readState(module);
    return armModule({ takeId, address: module }, state, "arm", live, base);
  }

  /** Sends `arm()` (never armed) or `poke()` (missed) to the module, then reads the new booking back. */
  async function armModule(row: { takeId: string; address: string }, state: ModuleState, action: "arm" | "poke", live: boolean, base: ArmResult): Promise<ArmResult> {
    const module = getAddress(row.address);
    const result: ArmResult = { ...base, module, nextPokeAt: state.nextPokeAt, ...(state.pokeInterval ? { pokeInterval: state.pokeInterval } : {}) };
    const nowSec = Math.floor(clock.now() / 1000);
    if (state.nextPokeAt > nowSec) return { ...result, status: "pending", detail: "a booked second is still ahead" };
    if (state.balanceTinybar < state.minReserve) {
      return { ...result, status: "underfunded", detail: `the module holds ${state.balanceTinybar} tinybars, below its ${state.minReserve} reserve: send HBAR to ${module}` };
    }
    const blocked = await gate(row.takeId, action === "arm" ? "armSchedule" : "pokeMissed");
    if (blocked) return { ...result, status: "failed", detail: blocked };
    const tx: TxRequest = { target: module, calldata: action === "arm" ? encodeArm() : encodePoke(), value: "0" };
    if (!live) return { ...result, status: "dry_run", detail: `not sent: dry run (${action}())` };
    const sim = await simulate(tx);
    if (!sim.ok) return { ...result, status: "failed", detail: sim.error! };
    try {
      const sent = await send(tx, FALLBACK_GAS[action], sim.gas);
      if (!sent.success) return { ...result, status: "failed", txId: sent.txId, detail: `transaction ${sent.status}` };
      // testnet: an arm() that booked (PokeScheduled in its receipt) read back as unbooked a second later, so re-read until the change shows
      let view = { exited: false, after: undefined as ModuleState | undefined };
      for (let i = 0; i < readRetry.attempts; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, readRetry.delayMs));
        view = { exited: action === "poke" && (await vault.take(row.takeId)).state === "exited", after: undefined };
        if (view.exited) break;
        view.after = await readState(module);
        if (view.after.nextPokeAt > nowSec) break;
      }
      if (view.exited) {
        await store.recordSchedule(module, { next: null, status: "exited", lastPokeAt: clock.now(), checkedAt: clock.now() });
        return { ...result, status: "exited", txId: sent.txId, detail: "the poke found the rule fired and exited the take" };
      }
      const after = view.after!;
      await store.recordSchedule(module, { next: after.nextPokeAt > 0 ? after.nextPokeAt * 1000 : null, scheduleAddress: after.schedule === ZERO ? null : after.schedule, count: after.count, status: after.nextPokeAt > nowSec ? "pending" : "missed", checkedAt: clock.now(), ...(action === "poke" ? { lastPokeAt: clock.now() } : {}) });
      return { ...result, status: after.nextPokeAt > nowSec ? "armed" : "failed", txId: sent.txId, nextPokeAt: after.nextPokeAt, ...(after.nextPokeAt > nowSec ? {} : { detail: "the call succeeded but the module did not book a schedule (the take may have exited, or HSS had no capacity)" }) };
    } catch (err) {
      return { ...result, status: "failed", detail: `send outcome unknown (${err instanceof Error ? err.message : String(err)})` };
    }
  }

  async function reclaim(row: RuleScheduleRow, state: ModuleState, live: boolean, pass: SchedulePass): Promise<void> {
    const module = getAddress(row.address);
    if (state.balanceTinybar === 0n) {
      await store.recordSchedule(module, { status: "closed", next: null, checkedAt: clock.now() });
      return;
    }
    // Policy gate (postCore: the module call is decoded; deny or needs_approval means nothing is sent), in a dry run too.
    const tx: TxRequest = { target: module, calldata: encodeReclaim(), value: "0" };
    const blocked = await gateModuleCall(row.takeId, module, "reclaimReserve", tx);
    if (blocked) {
      pass.failed.push({ takeId: row.takeId, error: `reclaim: ${blocked}` });
      return;
    }
    const entry = { takeId: row.takeId, module, dryRun: !live } as SchedulePass["reclaimed"][number];
    pass.reclaimed.push(entry);
    if (!live) return;
    const sim = await simulate(tx);
    if (!sim.ok) {
      pass.reclaimed.pop();
      throw new Error(`reclaim: ${sim.error}`);
    }
    const sent = await send(tx, FALLBACK_GAS.reclaim, sim.gas);
    if (!sent.success) throw new Error(`reclaim: transaction ${sent.status}`);
    entry.txId = sent.txId;
    await store.recordSchedule(module, { status: "closed", next: null, checkedAt: clock.now() });
  }

  async function examine(row: RuleScheduleRow, pass: SchedulePass, live: boolean): Promise<void> {
    const module = getAddress(row.address);
    const takeId = row.takeId;
    const flag = (kind: DiscrepancyKind, detail: string): void => {
      pass.discrepancies.push({ takeId, module, kind, detail });
      logger.warn("rule schedule discrepancy", { takeId, module, kind, detail });
    };
    const take = await vault.take(takeId);

    // 1. vault against the database
    const dbOpen = row.takeStatus === "open" || row.takeStatus === "partial";
    if (dbOpen && take.state === "exited") flag("take_closed_on_vault", `takes.status is ${row.takeStatus} but the vault reports the take exited`);
    else if (dbOpen && take.state === "none") flag("take_unknown_on_vault", `takes.status is ${row.takeStatus} but the vault has never opened the take`);
    else if (!dbOpen && take.state === "open") flag("take_open_on_vault", `takes.status is ${row.takeStatus ?? "missing"} but the vault still reports the take open`);
    if (take.state === "open") {
      if (!take.rule) flag("module_not_registered", `the vault has no rule module for the take (the database has ${module})`);
      else if (take.rule.toLowerCase() !== module.toLowerCase()) flag("different_module_registered", `the vault registered ${take.rule}, the database has ${module}`);
    }

    const state = await readState(module);

    // 2. a take that is no longer open: nothing to arm; return the reserve
    if (take.state !== "open") {
      await reclaim(row, state, live, pass);
      return;
    }

    // 3. snapshot, and a SCHEDULE_ARMED for every booking not published yet (the module's own re-arms show up as scheduleCount growth)
    const mirror = await mirrorStatus(state);
    const nowMs = clock.now();
    const missed = state.nextPokeAt > 0 && nowMs > (state.nextPokeAt * 1000) + graceMs;
    const neverArmed = state.nextPokeAt === 0 && state.count === 0;
    const status = missed || neverArmed ? "missed" : "pending";
    await store.recordSchedule(module, {
      next: state.nextPokeAt > 0 ? state.nextPokeAt * 1000 : null,
      scheduleAddress: state.schedule === ZERO ? null : state.schedule,
      count: state.count,
      status,
      checkedAt: nowMs,
    });
    if (state.count > row.publishedCount) {
      if (await publishArmed(row, state, "observed")) {
        pass.published++;
        await store.recordSchedule(module, { publishedCount: state.count });
      }
    }
    if (mirror === "pending" && missed) flag("schedule_not_executed", `schedule ${state.schedule} was due at ${new Date(state.nextPokeAt * 1000).toISOString()} and the mirror node shows it unexecuted`);
    // testnet: a module holding 4.96 HBAR booked its poke (MIN_RESERVE was 2 HBAR, now 8) and HSS ran it at the booked second, but the payer
    // must cover the whole gas limit up front (4M gas at 181 tinybars = 7.24 HBAR): the scheduled call failed with INSUFFICIENT_PAYER_BALANCE.
    // MIN_RESERVE covers that hold at the measured gas price; this check still catches a gas price above it.
    if (state.balanceTinybar >= state.minReserve && state.executionReserve !== undefined && state.balanceTinybar < state.executionReserve) {
      flag("module_underfunded", `the module holds ${state.balanceTinybar} tinybars; its scheduled poke needs ${state.executionReserve} up front (POKE_GAS_LIMIT at today's gas price) or it fails with INSUFFICIENT_PAYER_BALANCE: send HBAR to ${module}`);
    }
    if (state.balanceTinybar < state.minReserve) flag("module_underfunded", `the module holds ${state.balanceTinybar} tinybars (reserve ${state.minReserve}): its next wake-up cannot be booked until it is funded`);

    // 4. recover a schedule that was never booked or did not fire
    if (!missed && !neverArmed) return;
    const action: "arm" | "poke" = neverArmed ? "arm" : "poke";
    const armed = await armModule(row, state, action, live, { takeId, status: "pending", dryRun: !live });
    if (armed.status === "dry_run" || armed.status === "armed" || armed.status === "exited") {
      pass.recovered.push({ takeId, module, action, dryRun: armed.status === "dry_run", ...(armed.txId ? { txId: armed.txId } : {}) });
      if (armed.status === "armed") {
        const after = await readState(module);
        if (await publishArmed(row, after, action)) {
          pass.published++;
          await store.recordSchedule(module, { publishedCount: after.count });
        }
      }
      // a poke of a fired rule exits the take: tell the store like the keeper does
      if (armed.status === "exited") await store.markTriggered(takeId);
    } else if (armed.status === "underfunded" || armed.status === "failed") {
      pass.failed.push({ takeId, error: armed.detail ?? armed.status });
    }
  }

  async function pass(options: { dryRun?: boolean } = {}): Promise<SchedulePass> {
    const result: SchedulePass = { checked: 0, recovered: [], reclaimed: [], published: 0, discrepancies: [], failed: [] };
    const live = isLive(options);
    for (const row of await store.scheduleRows()) {
      result.checked++;
      try {
        await examine(row, result, live);
      } catch (err) {
        result.failed.push({ takeId: row.takeId, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (result.recovered.length > 0 || result.reclaimed.length > 0 || result.discrepancies.length > 0 || result.failed.length > 0) {
      logger.info("rule schedule pass", { checked: result.checked, recovered: result.recovered.length, reclaimed: result.reclaimed.length, discrepancies: result.discrepancies.length, failed: result.failed.length });
    }
    return result;
  }

  return { pass, arm };
}
