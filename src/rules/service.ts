// Rule module installer and keeper (PROPOSAL 6.8): after a take opens on a TakeVault, compile its kill conditions, deploy the module as a
// clone, register it on the vault, and mark the conditions it enforces as on-chain. Later `poke` exits the take when the module says so.
//
// Every state-changing call is: policy gate (postCore) -> simulation (read-only) -> send only with LIVE_TX=1 and `dryRun !== true`.
// Dry runs send nothing and persist nothing. The chain is the source of truth for idempotency (the clone exists / the vault has a rule),
// so a retry after a crash never sends twice: `create` returns the existing module and `registerRule` is skipped once the vault has one.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, parseAbi, type Address, type Hex } from "viem";
import { systemClock } from "../lib/clock.js";
import type { Env } from "../config/env.js";
import type { SendResult, TxSender } from "../executor/types.js";
import { sha256Hex } from "../lib/hash.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { MirrorClient } from "../lib/mirror.js";
import { toEvmAddress, weibarToTinybar, type HederaPublicClient } from "../lib/rpc.js";
import type { Clock, HcsPublisher, PolicyEngine } from "../shared/ports.js";
import { CHECK_INTERVAL_MAX_SEC, CHECK_INTERVAL_MIN_SEC, type KillCondition, type Network, type TxRequest } from "../shared/schemas.js";
import { createVaultClient, type VaultClient, type VaultTake } from "../vault/client.js";
import { encodeDeleverage, encodeExit, encodeSetDeleverageRoute, pathEnds, type VaultDeleverageRoute } from "../vault/encode.js";
import { publishDeleverageExecuted, readDeleverageOutcome, type DeleverageOutcome } from "../flash/deleverage.js";
import { lendingPoolAbi } from "../flash/abis.js";
import { CHAINLINK_FEEDS } from "../watcher/chainlink.js";
import { PAIR_ALIASES } from "../watcher/feeds.js";
import { ruleModuleAbi, ruleModuleFactoryAbi } from "./abis.js";
import { compileKillConditions, type CompileContext, type Placement } from "./compile.js";
import { moduleCodehash, moduleInitCodeHash, readRuleArtifacts, ruleArtifactsAvailable, type RuleVariant } from "./artifacts.js";
import { DEFAULT_CHECK_INTERVAL_SEC, FALLBACK_GAS_PRICE_TINYBAR, estimateCheckCost, horizonSecFor, type CheckCost } from "./cost.js";
import { encodeArm, encodeCreateModule, encodePoke, encodeRegisterRule, nodeArg, predictModuleAddress, ruleParamsHash } from "./encode.js";
import type { ScheduleKeeper } from "./schedule.js";
import { RULE_REASON, buildNodes, describeTree, treeFor, validateNodes, type PrimitiveSpec, type RuleNode, type RuleTree } from "./spec.js";
import type { RuleStore } from "./store.js";

/** Modules are full contracts since S4 (the S2 template `rule-module-clone-v1` was an EIP-1167 proxy; its rows keep that id). */
export const RULE_TEMPLATE_ID = "rule-module-v2";
/** S7: the DeleverageRuleModule (a HealthFactorBelow trigger runs the vault's flash deleverage instead of the full exit). */
export const DELEVERAGE_TEMPLATE_ID = "rule-module-deleverage-v1";
const GAS_CAP = 15_000_000;
const GAS_MARGIN_PERCENT = 125n;
const FALLBACK_GAS = { create: 3_000_000, register: 600_000, poke: 3_000_000, route: 400_000, arm: 1_500_000 } as const;
/** A deleverage runs a flash loan and a swap inside the poke, then possibly the full exit: more gas than a plain exit. */
const DELEVERAGE_POKE_GAS = 6_000_000;

export type InstallStatus =
  /** No kill condition can be enforced on-chain (or the take has none); the watcher keeps all of them. */
  | "none"
  /** Dry run: what would be deployed and registered; nothing was sent or stored. */
  | "dry_run"
  /** Module deployed, registered on the vault and recorded. */
  | "installed"
  /** The vault already has a rule for the take (this run or an earlier one). */
  | "already_installed"
  /** The take is not open on the vault (never opened, or already exited): nothing to protect. */
  | "not_open"
  | "failed";

export type StepStatus = "simulated" | "settled" | "skipped" | "failed";

export interface InstallStep {
  name: "createModule" | "setDeleverageRoute" | "registerRule" | "fundReserve" | "armSchedule";
  tx: TxRequest;
  status: StepStatus;
  txId?: string;
  detail?: string;
}

export interface RuleInstallResult {
  takeId: string;
  status: InstallStatus;
  dryRun: boolean;
  /** The module's address (predicted in a dry run). */
  module?: Address;
  tree?: RuleTree;
  nodes?: RuleNode[];
  /** `keccak256(abi.encode(vault, takeId, nodes, pokeInterval))`: what the deployed module reports as `paramsHash()`. */
  paramsHash?: Hex;
  /** Seconds between the module's scheduled self-checks (its `pokeInterval`, part of its identity). */
  checkIntervalSec?: number;
  /** The HBAR reserve sent to the module for its scheduled checks (planned in a dry run). */
  reserve?: ReserveView;
  /** The module code hash the vault owner has to have approved. */
  codehash?: Hex;
  onchain: PrimitiveSpec[];
  offchain: KillCondition[];
  placements: Placement[];
  steps: InstallStep[];
  error?: string;
  /** S7: which module contract the take got. `deleverage` only when the take qualified (see `DeleverageConfig.intent`) and the route could be sized. */
  variant?: RuleVariant;
  /** S7: the flash deleverage committed on the vault for this take (`variant: "deleverage"`). */
  route?: VaultDeleverageRoute;
  /** S7: why a qualifying take got the plain exit variant. */
  deleverageSkipped?: string;
}

/** The reserve a module is funded with (JSON-safe view of `CheckCost`). */
export interface ReserveView {
  /** Tinybars to send (after subtracting what the module already holds). */
  sendTinybar: string;
  reserveHbar: number;
  upfrontHbar: number;
  hbarPerCheck: number;
  checks: number;
  checksToFund: number;
  perDay: number;
  capped: boolean;
  horizonSec: number;
  /** Tinybars per gas used for the up-front hold, and whether it came from eth_gasPrice. */
  gasPriceTinybar: string;
  gasPriceSource: "rpc" | "fallback";
}

export const reserveView = (cost: CheckCost, extra: { sendTinybar: bigint; horizonSec: number; gasPriceTinybar: bigint; gasPriceSource: "rpc" | "fallback" }): ReserveView => ({
  sendTinybar: extra.sendTinybar.toString(),
  reserveHbar: cost.reserveHbar,
  upfrontHbar: cost.upfrontHbar,
  hbarPerCheck: cost.hbarPerCheck,
  checks: cost.checks,
  checksToFund: cost.checksToFund,
  perDay: cost.perDay,
  capped: cost.capped,
  horizonSec: extra.horizonSec,
  gasPriceTinybar: extra.gasPriceTinybar.toString(),
  gasPriceSource: extra.gasPriceSource,
});

/** What a take wants from a deleverage-capable module (src/services/rules.ts derives it from the take's legs and risk dial). */
export interface DeleverageIntent {
  debtAsset: string;
  collateralAsset: string;
  /** The health factor to restore (e.g. 1.5). */
  targetHealthFactor: number;
  slippageBps?: number;
}

export interface DeleverageConfig {
  /** The deployed DeleverageRuleModuleFactory. */
  factory: Address;
  /** `undefined` = the take keeps the plain exit module (no Bonzo leg at risk, risk dial below 3, ...). */
  intent(takeId: string): Promise<DeleverageIntent | undefined>;
  /** Sizes the route to commit from the vault's position (`planDeleverageRoute` in src/flash/deleverage.ts). Throws when it cannot be sized. */
  plan(takeId: string, intent: DeleverageIntent, triggerLevel: number): Promise<VaultDeleverageRoute>;
}

export interface RuleServiceDeps {
  env: Env;
  network: Network;
  /** The TakeVault the takes live on. */
  vault: Address;
  /** The deployed RuleModuleFactory. */
  factory: Address;
  /** `getGasPrice` sizes the reserve's up-front gas hold; `getBalance` tops a module up only by what it lacks. */
  rpc: Pick<HederaPublicClient, "getCode" | "readContract"> & Partial<Pick<HederaPublicClient, "getBlockNumber" | "getContractEvents" | "getGasPrice" | "getBalance">>;
  store: RuleStore;
  /** Simulates the deployment before sending (read-only `eth_estimateGas`-style call). Optional. */
  mirror?: Pick<MirrorClient, "callContract">;
  /** Used only when LIVE_TX=1 and the call is not a dry run. */
  sender?: TxSender;
  /** EVM address simulations run from (the operator account; must hold HBAR). */
  from?: string;
  policy?: PolicyEngine;
  logger?: Logger;
  /** Bonzo LendingPool for healthFactorBelow conditions (default: BONZO_LENDING_POOL_TESTNET on testnet). */
  bonzoPool?: Address | string;
  /** Books the module's first HSS wake-up after registration (S4, schedule.ts). Without it the module is armed by the keeper's next pass. */
  scheduler?: Pick<ScheduleKeeper, "arm">;
  /** S7: deleverage-capable modules. Without it every take gets the plain exit module. */
  deleverage?: DeleverageConfig;
  /** S7: where FLASH_EXECUTED (with the take id) is published after a poke that ran a deleverage. */
  hcs?: Pick<HcsPublisher, "publish">;
  /** Overrides for the compile context (tests, a second feed). */
  compile?: Partial<Pick<CompileContext, "feeds" | "secondary" | "maxStalenessSec" | "feedDecimals">>;
  /** Repository root for the proof references stored with the module (default: cwd). */
  root?: string;
  /** Read-back after a live send (readBack). Default 8 attempts, 2 s apart. */
  readRetry?: { attempts?: number; delayMs?: number };
  /**
   * Seconds between a take's scheduled on-chain checks (the module's `pokeInterval`): the take's intake choice, else the profile's
   * `checkIntervalSec` (src/services/rules.ts). Default 3600. Part of the module's identity (address and params hash).
   */
  checkIntervalFor?(takeId: string): Promise<number>;
  /** The thesis horizon in days, for sizing the module's reserve (a timeAfter deadline wins). Default: 30 days, capped by RULE_RESERVE_MAX_HBAR. */
  horizonDaysFor?(takeId: string): Promise<number | undefined>;
  /** Module addresses the policy engine's rule-module decoder answers for (runtime `ruleModules`); the installer adds the module it funds. */
  knownModules?: Set<string>;
  clock?: Clock;
}

export interface InstallOptions {
  /** Default: dry unless LIVE_TX=1. `true` forces a dry run even with LIVE_TX=1. */
  dryRun?: boolean;
}

export interface PokeResult {
  takeId: string;
  status: "no_rule" | "not_open" | "idle" | "dry_run" | "poked" | "failed";
  dryRun: boolean;
  module?: Address;
  reason?: number;
  txId?: string;
  error?: string;
  /** S7: the poke was (or, in a dry run, would be) a flash deleverage rather than an exit. */
  action?: "exit" | "deleverage";
  /** S7: what the vault did on a live deleverage poke. */
  outcome?: DeleverageOutcome;
}

export interface RuleService {
  install(takeId: string, options?: InstallOptions): Promise<RuleInstallResult>;
  /** Reads `module.check()` and, when triggered, pokes it (permissionless; the module exits only its own take). */
  poke(takeId: string, options?: InstallOptions): Promise<PokeResult>;
  /** The read-only view of a take's module: what it enforces and whether it would fire now. */
  inspect(takeId: string): Promise<{ module?: Address; triggered?: boolean; reason?: number; takeState?: VaultTake["state"] }>;
}

const feedDecimalsAbi = parseAbi(["function decimals() view returns (uint8)"]);

/** Source files whose hashes go on the module row, so an audit can tell which proofs covered the deployed template. */
function proofReferences(root: string): { testReportUri?: string; halmosReportUri?: string; halmosHash?: string } {
  const halmos = "contracts/test/halmos/RuleModule.halmos.t.sol";
  const tests = "contracts/test/RuleModule.t.sol";
  const out: { testReportUri?: string; halmosReportUri?: string; halmosHash?: string } = {};
  try {
    out.halmosHash = `sha256:${sha256Hex(readFileSync(join(root, halmos)))}`;
    out.halmosReportUri = halmos;
  } catch {
    // sources are not on this machine (a deployed service): the row keeps no reference
  }
  try {
    readFileSync(join(root, tests));
    out.testReportUri = tests;
  } catch {
    // see above
  }
  return out;
}

export function createRuleService(deps: RuleServiceDeps): RuleService {
  const { env, network, store } = deps;
  const logger = deps.logger ?? createLogger("rules");
  const vault: VaultClient = createVaultClient({ env, network, rpc: deps.rpc as HederaPublicClient, address: deps.vault });
  const factory = getAddress(deps.factory);
  const vaultAddress = getAddress(deps.vault);
  const root = deps.root ?? process.cwd();
  const bonzoPool = deps.bonzoPool ?? (network === "testnet" ? env.BONZO_LENDING_POOL_TESTNET : undefined);

  const isLive = (options: InstallOptions): boolean => env.LIVE_TX && options.dryRun !== true && deps.sender !== undefined;
  const readRetry = { attempts: 8, delayMs: 2_000, ...deps.readRetry };

  /**
   * Hedera's JSON-RPC reads are served from the mirror node, which trails consensus by a few seconds: right after a send settled, a read can
   * still show the old state (measured on testnet: `takeInfo` missed a registerRule that had settled). Re-reads until `fresh` holds.
   */
  async function readBack<T>(read: () => Promise<T>, fresh: (value: T) => boolean): Promise<T> {
    let value = await read();
    for (let i = 1; i < readRetry.attempts && !fresh(value); i++) {
      await new Promise((r) => setTimeout(r, readRetry.delayMs));
      value = await read();
    }
    return value;
  }

  /**
   * Where the module for this composition lives and the code hash the owner has to approve. The chain is the source of truth
   * (`factory.predict`, `factory.moduleCodehash`); with the factory unreachable they come from the forge artifacts (`npm run contracts:build`).
   */
  async function resolveModule(takeHex: Hex, nodes: readonly RuleNode[], pokeInterval: number, variant: RuleVariant = "exit", factoryAddress: Address = factory): Promise<{ module: Address; codehash: Hex }> {
    try {
      const [module, codehash] = await Promise.all([
        deps.rpc.readContract({ address: factoryAddress, abi: ruleModuleFactoryAbi, functionName: "predict", args: [vaultAddress, takeHex, nodes.map(nodeArg), pokeInterval] }),
        deps.rpc.readContract({ address: factoryAddress, abi: ruleModuleFactoryAbi, functionName: "moduleCodehash" }),
      ]);
      return { module: getAddress(module as string), codehash: codehash as Hex };
    } catch (err) {
      if (!ruleArtifactsAvailable(root, variant)) throw new Error(`the rule factory ${factoryAddress} could not be read (${err instanceof Error ? err.message : String(err)}) and there are no forge artifacts to compute from`);
      const artifacts = readRuleArtifacts(root, variant);
      return {
        module: predictModuleAddress({ factory: factoryAddress, initCodeHash: moduleInitCodeHash(artifacts, factoryAddress), vault: vaultAddress, takeId: takeHex, nodes, pokeInterval }),
        codehash: moduleCodehash(artifacts, factoryAddress),
      };
    }
  }

  /**
   * S7: the deleverage variant for a take, when one is configured, the take qualifies (`deps.deleverage.intent`: a Bonzo leg at risk dial 3)
   * and a HealthFactorBelow condition is enforced on-chain. The route is sized from the vault's position now; a take whose route cannot be
   * sized (no debt yet, target out of reach) keeps the plain exit module, which is never worse than before.
   */
  async function deleveragePlan(takeId: string, onchain: readonly PrimitiveSpec[]): Promise<{ route?: VaultDeleverageRoute; skipped?: string }> {
    const cfg = deps.deleverage;
    if (!cfg) return {};
    const health = onchain.find((p): p is Extract<PrimitiveSpec, { kind: "healthFactorBelow" }> => p.kind === "healthFactorBelow");
    if (!health) return {};
    let intent: DeleverageIntent | undefined;
    try {
      intent = await cfg.intent(takeId);
    } catch (err) {
      return { skipped: `the take's deleverage intent could not be read: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!intent) return {};
    try {
      return { route: await cfg.plan(takeId, intent, Number(health.levelWad) / 1e18) };
    } catch (err) {
      const skipped = `no deleverage route: ${err instanceof Error ? err.message : String(err)}`;
      logger.warn("deleverage route not sized; the take keeps the exit module", { takeId, error: skipped });
      return { skipped };
    }
  }

  /** `decimals()` of the Chainlink proxies the price conditions name, read once; 8 for `.../USD` feeds when the read fails. */
  async function feedDecimalsFor(conditions: readonly KillCondition[]): Promise<Map<string, number>> {
    const feeds = deps.compile?.feeds ?? CHAINLINK_FEEDS[network];
    const out = new Map<string, number>();
    for (const c of conditions) {
      if (c.kind !== "priceCross") continue;
      const entry = feeds[c.pair] ?? feeds[PAIR_ALIASES[c.pair] ?? c.pair];
      if (!entry) continue;
      const address = getAddress(entry.address);
      if (out.has(address)) continue;
      try {
        const d = await deps.rpc.readContract({ address, abi: feedDecimalsAbi, functionName: "decimals" });
        out.set(address, Number(d));
      } catch {
        // falls back to the default of the compile step
      }
    }
    return out;
  }

  async function takeOnVault(takeId: string): Promise<VaultTake | undefined> {
    try {
      return await vault.take(takeId);
    } catch (err) {
      logger.warn("vault take read failed", { takeId, error: String(err) });
      return undefined;
    }
  }

  /**
   * False when a token on one of the take's committed exit routes has no feed on the vault. `navValue` skips unpriced tokens, so buying
   * one looks like a loss of the HBAR spent and an on-chain drawdown would fire on the first poke (testnet: SAUCE has no Chainlink feed).
   * A read error keeps the old answer (true): the vault's own `entryComplete` still applies.
   */
  async function routesPriced(takeId: string): Promise<boolean> {
    try {
      const tokens = new Set<string>();
      for (const route of await vault.routes(takeId)) {
        const { tokenIn, tokenOut } = pathEnds(route.path);
        tokens.add(tokenIn.toLowerCase());
        tokens.add(tokenOut.toLowerCase());
      }
      for (const token of tokens) {
        if (!(await vault.feed(token))) {
          logger.info("drawdown kept off-chain: the vault has no feed for a route token", { takeId, token });
          return false;
        }
      }
      return true;
    } catch (err) {
      logger.warn("vault route feeds unreadable", { takeId, error: String(err) });
      return true;
    }
  }

  /** Policy gate for one call. Returns an error message when the engine does not allow it. */
  async function gate(takeId: string, action: string, tx: TxRequest, exit = false): Promise<string | undefined> {
    if (!deps.policy) return undefined;
    const decision = await deps.policy.evaluate("postCore", {
      network,
      // an exit is what a fired module does: judged like every other vault exit (risk reducing)
      phase: exit ? "monitor" : "execute",
      takeId,
      venue: "vault",
      action,
      tx,
      usdValue: 0,
      actor: "agent",
      ...(exit ? { params: { exit: true } } : {}),
    });
    if (decision.outcome === "allow") return undefined;
    const reasons = decision.reasons.map((r) => `${r.rule}: ${r.message}`).join("; ");
    return `policy ${decision.outcome}${reasons ? `: ${reasons}` : ""}`;
  }

  /** The take's check interval: the injected choice (intake, then profile), else 3600 s. An out-of-range choice is an error, never clamped. */
  async function checkIntervalOf(takeId: string): Promise<number | string> {
    let seconds = DEFAULT_CHECK_INTERVAL_SEC;
    if (deps.checkIntervalFor) {
      try {
        seconds = await deps.checkIntervalFor(takeId);
      } catch (err) {
        logger.warn("check interval unreadable: using the default", { takeId, error: String(err), seconds });
      }
    }
    if (!Number.isInteger(seconds) || seconds < CHECK_INTERVAL_MIN_SEC || seconds > CHECK_INTERVAL_MAX_SEC) {
      return `check interval ${seconds}s outside ${CHECK_INTERVAL_MIN_SEC}..${CHECK_INTERVAL_MAX_SEC} s`;
    }
    return seconds;
  }

  interface PlannedReserve {
    view: ReserveView;
    /** What the operator sends (tinybars): the reserve minus what the module already holds. */
    send: bigint;
    reserveTinybar: bigint;
    /** The transfer as the policy engine sees it: plain HBAR to the module (the rule-module decoder answers for an empty calldata). */
    tx: TxRequest;
  }

  /**
   * The HBAR reserve for the module's scheduled checks: POKE_GAS_LIMIT x today's gas price (HSS holds it up front) + one check's cost
   * (2.6 HBAR) per check over the take's horizon (until its timeAfter deadline, else the thesis horizon), capped by RULE_RESERVE_MAX_HBAR.
   */
  async function planReserve(takeId: string, module: Address, onchain: readonly PrimitiveSpec[], intervalSec: number, deployed: boolean): Promise<PlannedReserve> {
    // the policy engine's rule-module decoder answers only for modules it was told about (the transfer and arm() are gated as module calls)
    deps.knownModules?.add(module.toLowerCase());
    let gasPriceTinybar = FALLBACK_GAS_PRICE_TINYBAR;
    let gasPriceSource: "rpc" | "fallback" = "fallback";
    if (deps.rpc.getGasPrice) {
      try {
        gasPriceTinybar = weibarToTinybar(await deps.rpc.getGasPrice(), { exact: false });
        gasPriceSource = "rpc";
      } catch (err) {
        logger.debug("gas price unavailable: the reserve uses the testnet measurement", { error: String(err) });
      }
    }
    let horizonDays: number | undefined;
    try {
      horizonDays = await deps.horizonDaysFor?.(takeId);
    } catch {
      // the default horizon applies
    }
    const deadlines = onchain.flatMap((p) => (p.kind === "timeAfter" ? [p.unix] : []));
    const nowSec = Math.floor((deps.clock ?? systemClock).now() / 1000);
    const horizonSec = horizonSecFor({ nowSec, ...(deadlines.length > 0 ? { deadlineUnix: Math.min(...deadlines) } : {}), ...(horizonDays !== undefined ? { horizonDays } : {}) });
    const cost = estimateCheckCost({
      gasPriceWeibar: gasPriceTinybar * 10_000_000_000n,
      intervalSec,
      horizonSec,
      ...(env.RULE_RESERVE_MAX_HBAR !== undefined ? { maxReserveHbar: env.RULE_RESERVE_MAX_HBAR } : {}),
    });
    let held = 0n;
    if (deployed && deps.rpc.getBalance) {
      held = await deps.rpc.getBalance({ address: module }).then((wei) => weibarToTinybar(wei, { exact: false })).catch(() => 0n);
    }
    const sendTinybar = cost.reserveTinybar > held ? cost.reserveTinybar - held : 0n;
    return {
      view: reserveView(cost, { sendTinybar, horizonSec, gasPriceTinybar, gasPriceSource }),
      send: sendTinybar,
      reserveTinybar: cost.reserveTinybar,
      tx: { target: module, calldata: "0x", value: sendTinybar.toString() },
    };
  }

  const describeReserve = (r: ReserveView): string =>
    `${Number(BigInt(r.sendTinybar)) / 1e8} HBAR from the operator: ${r.upfrontHbar} HBAR up-front gas hold + ${r.checksToFund} checks x ${r.hbarPerCheck} HBAR${r.capped ? ` (capped by RULE_RESERVE_MAX_HBAR; the horizon needs ${r.checks})` : ""}`;

  /** Live: sends the reserve (operator -> module, a plain HBAR transfer) after the policy gate, then waits until the balance shows. */
  async function fundReserve(takeId: string, module: Address, reserve: PlannedReserve, step: InstallStep): Promise<void> {
    if (reserve.send === 0n) {
      Object.assign(step, { status: "skipped", detail: "the module already holds its reserve" });
      return;
    }
    deps.knownModules?.add(module.toLowerCase());
    const blocked = await gate(takeId, "fundRuleReserve", reserve.tx);
    if (blocked) {
      Object.assign(step, { status: "failed", detail: blocked });
      return;
    }
    const sender = deps.sender!;
    try {
      const sent = await sender.sendNative({ kind: "transferHbar", to: module, tinybars: reserve.send.toString() }, { transactionId: sender.newTransactionId() });
      step.txId = sent.txId;
      if (!sent.success) {
        Object.assign(step, { status: "failed", detail: `transaction ${sent.status}` });
        return;
      }
      Object.assign(step, { status: "settled", detail: describeReserve(reserve.view) });
      // the JSON-RPC relay reads from the mirror node: wait for the balance before arm() (the module refuses to book below MIN_RESERVE)
      const getBalance = deps.rpc.getBalance;
      if (getBalance) {
        await readBack(
          () => getBalance({ address: module }).then((wei) => weibarToTinybar(wei, { exact: false })).catch(() => 0n),
          (held) => held >= reserve.reserveTinybar,
        );
      }
    } catch (err) {
      Object.assign(step, { status: "failed", detail: `send outcome unknown (${err instanceof Error ? err.message : String(err)})` });
    }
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

  async function install(takeId: string, options: InstallOptions = {}): Promise<RuleInstallResult> {
    const live = isLive(options);
    const base: RuleInstallResult = { takeId, status: "none", dryRun: !live, onchain: [], offchain: [], placements: [], steps: [] };
    const fail = (error: string, extra: Partial<RuleInstallResult> = {}): RuleInstallResult => ({ ...base, ...extra, status: "failed", error });

    const stored = (await store.conditions(takeId)).filter((c) => c.status === "active");
    if (stored.length === 0) return base;

    const onVault = await takeOnVault(takeId);
    if (onVault?.state === "exited") return { ...base, status: "not_open", offchain: stored.map((c) => c.condition) };
    if (live && onVault?.state !== "open") return fail(`take ${takeId} is not open on the vault (${onVault?.state ?? "unreadable"}); install after the vault opened it`);

    const conditions = stored.map((c) => c.condition);
    const decimals = await feedDecimalsFor(conditions);
    const ctx: CompileContext = {
      network,
      ...(deps.compile?.feeds ? { feeds: deps.compile.feeds } : {}),
      ...(deps.compile?.secondary ? { secondary: deps.compile.secondary } : {}),
      ...(deps.compile?.maxStalenessSec !== undefined ? { maxStalenessSec: deps.compile.maxStalenessSec } : {}),
      feedDecimals: (feed, pair) => decimals.get(feed) ?? deps.compile?.feedDecimals?.(feed, pair) ?? (pair.toUpperCase().endsWith("/USD") ? 8 : undefined),
      ...(bonzoPool ? { bonzoPool } : {}),
      // a vault that could not price its holdings at open would make an on-chain drawdown fail closed forever, and one that cannot price a
      // token the take holds would count buying it as a loss
      drawdownOnchain: onVault ? onVault.entryComplete && (await routesPriced(takeId)) : true,
    };
    const compiled = compileKillConditions(conditions, ctx);
    const result: RuleInstallResult = { ...base, onchain: compiled.onchain, offchain: compiled.offchain, placements: compiled.placements };
    if (compiled.onchain.length === 0) return result;

    const tree = treeFor(compiled.onchain);
    const nodes = buildNodes(tree);
    const problems = validateNodes(nodes);
    if (problems.length > 0) return fail(`the compiled rule is invalid: ${problems.join("; ")}`, result);

    const takeHex = takeId as Hex;
    const interval = await checkIntervalOf(takeId);
    if (typeof interval === "string") return fail(interval, result);
    result.checkIntervalSec = interval;
    // S7: a take with a Bonzo leg at risk dial 3 gets the deleverage variant when its route can be sized (otherwise the plain exit module).
    const dl = await deleveragePlan(takeId, compiled.onchain);
    const variant: RuleVariant = dl.route ? "deleverage" : "exit";
    const moduleFactory = dl.route ? getAddress(deps.deleverage!.factory) : factory;
    let planned: { module: Address; codehash: Hex };
    try {
      planned = await resolveModule(takeHex, nodes, interval, variant, moduleFactory);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), result);
    }
    const { module, codehash } = planned;
    Object.assign(result, { tree, nodes, module, codehash, paramsHash: ruleParamsHash(vaultAddress, takeHex, nodes, interval), variant, ...(dl.route ? { route: dl.route } : {}), ...(dl.skipped ? { deleverageSkipped: dl.skipped } : {}) });
    logger.info("rule module planned", { takeId, module, variant, rule: describeTree(tree) });

    const record = async (): Promise<void> => {
      await store.upsertModule({ address: module, takeId, codehash, templateId: dl.route ? DELEVERAGE_TEMPLATE_ID : RULE_TEMPLATE_ID, ...proofReferences(root) });
      const assigned = compiled.placements.flatMap((p, i) => (p.enforcement === "onchain" ? [{ id: stored[i]!.id, moduleAddress: module }] : []));
      await store.markOnchain(takeId, assigned);
    };

    // The vault already has a rule: nothing to send (a retry, or an earlier run finished). When it is the planned module, the database is
    // brought in line: an earlier run can have registered it and stopped before recording it.
    if (onVault?.rule) {
      if (onVault.rule.toLowerCase() !== module.toLowerCase()) logger.warn("the take has a different rule module registered", { takeId, registered: onVault.rule, planned: module });
      else await record();
      return { ...result, status: "already_installed", module: onVault.rule };
    }

    const create: TxRequest = { target: moduleFactory, calldata: encodeCreateModule(vaultAddress, takeHex, nodes, interval), value: "0" };
    const register: TxRequest = { target: vaultAddress, calldata: encodeRegisterRule(takeHex, module), value: "0" };

    // 1. deploy (or find) the module
    const deployed = (await deps.rpc.getCode({ address: module }).catch(() => undefined)) ?? "0x";
    const exists = deployed !== "0x";
    const createStep: InstallStep = { name: "createModule", tx: create, status: exists ? "skipped" : "simulated", ...(exists ? { detail: "the module already exists" } : {}) };
    result.steps.push(createStep);
    if (!exists) {
      const blocked = await gate(takeId, "createRule", create);
      if (blocked) return failStep(result, createStep, blocked);
      const sim = await simulate(create);
      if (!sim.ok) return failStep(result, createStep, sim.error!);
      if (live) {
        const sent = await send(create, FALLBACK_GAS.create, sim.gas).catch((err: unknown) => err as Error);
        if (sent instanceof Error) return failStep(result, createStep, `send outcome unknown (${sent.message}); the chain state decides on the next run`);
        createStep.txId = sent.txId;
        if (!sent.success) return failStep(result, createStep, `transaction ${sent.status}`);
        createStep.status = "settled";
        const check = await readBack(
          () => verifyModule(module, vaultAddress, takeHex, result.paramsHash!),
          (c) => c === undefined || !/not initialized|could not be read back/.test(c),
        );
        if (check) return failStep(result, createStep, check, false);
      }
    }

    // 1b. S7: commit the flash deleverage on the vault before the deleverage-capable module is registered (the vault requires it). The
    //     operator commits it once; a route that is already there (a retry) is left alone.
    if (dl.route) {
      const routeTx: TxRequest = { target: vaultAddress, calldata: encodeSetDeleverageRoute(takeHex, dl.route), value: "0" };
      const committed = await vault.deleverageRoute(takeId).catch(() => undefined);
      const routeStep: InstallStep = { name: "setDeleverageRoute", tx: routeTx, status: committed ? "skipped" : "simulated", ...(committed ? { detail: "the vault already has the take's route" } : {}) };
      result.steps.push(routeStep);
      if (!committed) {
        const blockedRoute = await gate(takeId, "setDeleverageRoute", routeTx);
        if (blockedRoute) return failStep(result, routeStep, blockedRoute);
        if (live) {
          const sim = await simulate(routeTx);
          if (!sim.ok) return failStep(result, routeStep, sim.error!);
          const sentRoute = await send(routeTx, FALLBACK_GAS.route, sim.gas).catch((err: unknown) => err as Error);
          if (sentRoute instanceof Error) return failStep(result, routeStep, `send outcome unknown (${sentRoute.message}); the chain state decides on the next run`);
          routeStep.txId = sentRoute.txId;
          if (!sentRoute.success) return failStep(result, routeStep, `transaction ${sentRoute.status}`);
          routeStep.status = "settled";
        } else {
          routeStep.detail = "not sent: dry run";
        }
      }
    }

    // 2. register it on the vault (the vault checks the code hash against the owner's approval and the module's take id)
    const registerStep: InstallStep = { name: "registerRule", tx: register, status: "simulated" };
    result.steps.push(registerStep);
    const blocked = await gate(takeId, "registerRule", register);
    if (blocked) return failStep(result, registerStep, blocked);
    if (!live) {
      registerStep.detail = exists ? "not sent: dry run" : "not sent: dry run (the module does not exist yet, so the registration is not simulated)";
      // 3 (dry). the HBAR reserve the operator would send for the module's scheduled checks, and its first HSS wake-up (S4)
      const reserve = await planReserve(takeId, module, compiled.onchain, interval, exists);
      result.reserve = reserve.view;
      const fundStep: InstallStep = { name: "fundReserve", tx: reserve.tx, status: "simulated" };
      result.steps.push(fundStep);
      if (reserve.send === 0n) {
        Object.assign(fundStep, { status: "skipped", detail: "the module already holds its reserve" });
      } else {
        const fundBlocked = await gate(takeId, "fundRuleReserve", reserve.tx);
        if (fundBlocked) Object.assign(fundStep, { status: "failed", detail: fundBlocked });
        else fundStep.detail = `not sent: dry run (${describeReserve(reserve.view)})`;
      }
      result.steps.push({ name: "armSchedule", tx: { target: module, calldata: encodeArm(), value: "0" }, status: "simulated", detail: "not sent: dry run (arm() books the first wake-up once the reserve is in)" });
      return { ...result, status: "dry_run" };
    }
    const approved = await vault.ruleTemplateApproved(codehash).catch(() => false);
    if (!approved) return failStep(result, registerStep, `the vault owner has not approved the rule template code hash ${codehash} (approveRuleTemplate)`);
    if (dl.route) {
      if (!(await vault.deleverageTemplateApproved(codehash).catch(() => false))) {
        return failStep(result, registerStep, `the vault owner has not approved the deleverage template code hash ${codehash} (approveDeleverageTemplate)`);
      }
      if (!(await vault.flashExecutor().catch(() => undefined))) return failStep(result, registerStep, "the vault has no FlashExecutor (the owner sets it with setFlashExecutor)");
    }
    const sent = await send(register, FALLBACK_GAS.register).catch((err: unknown) => err as Error);
    if (sent instanceof Error) return failStep(result, registerStep, `send outcome unknown (${sent.message}); the chain state decides on the next run`);
    registerStep.txId = sent.txId;
    if (!sent.success) return failStep(result, registerStep, `transaction ${sent.status}`);
    registerStep.status = "settled";

    const after = await readBack(
      () => takeOnVault(takeId),
      (t) => t?.rule?.toLowerCase() === module.toLowerCase(),
    );
    if (after?.rule?.toLowerCase() !== module.toLowerCase()) return failStep(result, registerStep, "the vault does not report the module as the take's rule after registerRule", false);

    // 3. record it
    await record();

    // 4. fund the module's HBAR reserve for its scheduled checks (best effort: the module is installed either way, and the schedule keeper
    //    flags an underfunded module)
    const reserve = await planReserve(takeId, module, compiled.onchain, interval, true);
    result.reserve = reserve.view;
    const fundStep: InstallStep = { name: "fundReserve", tx: reserve.tx, status: "simulated" };
    result.steps.push(fundStep);
    await fundReserve(takeId, module, reserve, fundStep);

    // 5. book the first HSS wake-up (S4). Best effort: the module is installed either way and the schedule keeper arms any module that has no
    //    live schedule, so a missing reserve or a busy second only delays the first self-poke.
    const armTx: TxRequest = { target: module, calldata: encodeArm(), value: "0" };
    const armStep: InstallStep = { name: "armSchedule", tx: armTx, status: "skipped", detail: "no scheduler configured: the schedule keeper arms it" };
    result.steps.push(armStep);
    if (fundStep.status === "failed") {
      armStep.detail = "not armed: the reserve was not funded (the schedule keeper arms it once the module holds MIN_RESERVE)";
    } else if (!deps.scheduler) {
      deps.knownModules?.add(module.toLowerCase());
      const armBlocked = await gate(takeId, "armSchedule", armTx);
      if (armBlocked) Object.assign(armStep, { status: "failed", detail: armBlocked });
      else {
        const sentArm = await send(armTx, FALLBACK_GAS.arm).catch((err: unknown) => err as Error);
        if (sentArm instanceof Error) Object.assign(armStep, { status: "failed", detail: `send outcome unknown (${sentArm.message})` });
        else Object.assign(armStep, { txId: sentArm.txId, status: sentArm.success ? "settled" : "failed", detail: sentArm.success ? "arm() sent" : `transaction ${sentArm.status}` });
      }
    } else {
      try {
        const armed = await deps.scheduler.arm(takeId, { dryRun: false });
        armStep.status = armed.status === "armed" ? "settled" : armed.status === "failed" ? "failed" : "skipped";
        if (armed.txId) armStep.txId = armed.txId;
        armStep.detail = armed.detail ?? armed.status;
      } catch (err) {
        armStep.status = "failed";
        armStep.detail = err instanceof Error ? err.message : String(err);
      }
    }
    return { ...result, status: "installed" };
  }

  function failStep(result: RuleInstallResult, step: InstallStep, error: string, markFailed = true): RuleInstallResult {
    if (markFailed) step.status = "failed";
    step.detail = error;
    logger.warn("rule module install failed", { takeId: result.takeId, step: step.name, error });
    return { ...result, status: "failed", error: `${step.name}: ${error}` };
  }

  /** The deployed clone must be what was planned: initialized, bound to this vault and take, with the planned composition. */
  async function verifyModule(module: Address, vaultAddr: Address, takeId: Hex, paramsHash: Hex): Promise<string | undefined> {
    try {
      const read = <T>(functionName: string): Promise<T> => deps.rpc.readContract({ address: module, abi: ruleModuleAbi, functionName } as never) as Promise<T>;
      if (!(await read<boolean>("initialized"))) return "the deployed module is not initialized";
      if (getAddress(await read<string>("vault")) !== vaultAddr) return "the deployed module is bound to another vault";
      if ((await read<string>("takeId")).toLowerCase() !== takeId.toLowerCase()) return "the deployed module is bound to another take";
      if ((await read<string>("paramsHash")).toLowerCase() !== paramsHash.toLowerCase()) return "the deployed module's parameters differ from the plan";
      return undefined;
    } catch (err) {
      return `the deployed module could not be read back: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async function inspect(takeId: string): Promise<{ module?: Address; triggered?: boolean; reason?: number; takeState?: VaultTake["state"] }> {
    const take = await takeOnVault(takeId);
    if (!take?.rule) return { ...(take ? { takeState: take.state } : {}) };
    const module = getAddress(take.rule);
    try {
      const [triggered, reason] = (await deps.rpc.readContract({ address: module, abi: ruleModuleAbi, functionName: "check" })) as readonly [boolean, number];
      return { module, triggered, reason, takeState: take.state };
    } catch {
      return { module, takeState: take.state };
    }
  }

  async function poke(takeId: string, options: InstallOptions = {}): Promise<PokeResult> {
    const live = isLive(options);
    const base: PokeResult = { takeId, status: "idle", dryRun: !live };
    const seen = await inspect(takeId);
    if (!seen.module) return { ...base, status: "no_rule" };
    if (seen.takeState !== "open") return { ...base, status: "not_open", module: seen.module };
    if (!seen.triggered) return { ...base, module: seen.module, ...(seen.reason !== undefined ? { reason: seen.reason } : {}) };
    // The module's whole effect is `vault.exit(takeId, reason)` (S7: for a HealthFactorBelow trigger of a deleverage-capable module,
    // `vault.deleverage(takeId, DELEVERAGE)`): gate that (a risk-reducing call), not the module address.
    const reason = seen.reason ?? RULE_REASON.priceCross;
    const deleverage = reason === RULE_REASON.healthFactorBelow && (await store.moduleOf(takeId).catch(() => undefined))?.templateId === DELEVERAGE_TEMPLATE_ID;
    const action = deleverage ? "deleverage" : "exit";
    const effect: TxRequest = { target: vaultAddress, calldata: deleverage ? encodeDeleverage(takeId as Hex) : encodeExit(takeId as Hex, reason), value: "0" };
    const blocked = await gate(takeId, action, effect, true);
    if (blocked) return { ...base, status: "failed", module: seen.module, reason, action, error: blocked };
    if (!live) return { ...base, status: "dry_run", module: seen.module, reason, action };
    const tx: TxRequest = { target: seen.module, calldata: encodePoke(), value: "0" };
    const sim = await simulate(tx);
    if (!sim.ok) return { ...base, status: "failed", module: seen.module, reason, action, error: sim.error };
    const before = deleverage ? await healthFactorOfVault() : undefined;
    const fromBlock = deleverage ? await deps.rpc.getBlockNumber?.().catch(() => undefined) : undefined;
    try {
      const sent = await send(tx, deleverage ? DELEVERAGE_POKE_GAS : FALLBACK_GAS.poke, sim.gas);
      if (!sent.success) return { ...base, status: "failed", module: seen.module, reason, action, txId: sent.txId, error: `transaction ${sent.status}` };
      if (!deleverage) {
        await store.markTriggered(takeId);
        return { ...base, status: "poked", module: seen.module, reason, action, txId: sent.txId };
      }
      // A deleverage leaves the take open and the rule watching; only the vault's fallback (a full exit) ends it.
      const outcome = deps.rpc.getContractEvents
        ? await readDeleverageOutcome(deps.rpc as Pick<HederaPublicClient, "getContractEvents">, vaultAddress, takeId as Hex, fromBlock ?? 0n).catch(() => undefined)
        : undefined;
      if (outcome?.kind === "fallback_exit") await store.markTriggered(takeId);
      const hfAfter = await healthFactorOfVault();
      if (outcome) {
        await publishDeleverageExecuted(
          deps.hcs,
          { takeId, vault: vaultAddress, module: seen.module, outcome, hfBefore: before ?? null, hfAfter: hfAfter ?? null, txId: sent.txId, dryRun: false },
          (msg, data) => logger.warn(msg, data),
        );
      }
      return { ...base, status: "poked", module: seen.module, reason, action, txId: sent.txId, ...(outcome ? { outcome } : {}) };
    } catch (err) {
      return { ...base, status: "failed", module: seen.module, reason, action, error: `send outcome unknown (${err instanceof Error ? err.message : String(err)})` };
    }
  }

  /** The vault's health factor on the Bonzo pool as a plain number (null: no debt), undefined when it cannot be read. */
  async function healthFactorOfVault(): Promise<number | null | undefined> {
    if (!bonzoPool) return undefined;
    try {
      const data = (await deps.rpc.readContract({ address: getAddress(toEvmAddress(bonzoPool)), abi: lendingPoolAbi, functionName: "getUserAccountData", args: [vaultAddress] })) as readonly bigint[];
      const hf = data[5]!;
      return hf >= 2n ** 255n ? null : Number(hf) / 1e18;
    } catch {
      return undefined;
    }
  }

  return { install, poke, inspect };
}
