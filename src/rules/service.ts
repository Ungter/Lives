// Rule module installer and keeper (PROPOSAL 6.8): after a take opens on a TakeVault, compile its kill conditions, deploy the module as a
// clone, register it on the vault, and mark the conditions it enforces as on-chain. Later `poke` exits the take when the module says so.
//
// Every state-changing call is: policy gate (postCore) -> simulation (read-only) -> send only with LIVE_TX=1 and `dryRun !== true`.
// Dry runs send nothing and persist nothing. The chain is the source of truth for idempotency (the clone exists / the vault has a rule),
// so a retry after a crash never sends twice: `create` returns the existing module and `registerRule` is skipped once the vault has one.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, parseAbi, type Address, type Hex } from "viem";
import type { Env } from "../config/env.js";
import type { SendResult, TxSender } from "../executor/types.js";
import { sha256Hex } from "../lib/hash.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HederaPublicClient } from "../lib/rpc.js";
import type { PolicyEngine } from "../shared/ports.js";
import type { KillCondition, Network, TxRequest } from "../shared/schemas.js";
import { createVaultClient, type VaultClient, type VaultTake } from "../vault/client.js";
import { encodeExit } from "../vault/encode.js";
import { CHAINLINK_FEEDS } from "../watcher/chainlink.js";
import { PAIR_ALIASES } from "../watcher/feeds.js";
import { ruleModuleAbi, ruleModuleFactoryAbi } from "./abis.js";
import { compileKillConditions, type CompileContext, type Placement } from "./compile.js";
import { moduleCodehash, moduleInitCodeHash, readRuleArtifacts, ruleArtifactsAvailable } from "./artifacts.js";
import { encodeArm, encodeCreateModule, encodePoke, encodeRegisterRule, nodeArg, predictModuleAddress, ruleParamsHash } from "./encode.js";
import type { ScheduleKeeper } from "./schedule.js";
import { RULE_REASON, buildNodes, describeTree, treeFor, validateNodes, type PrimitiveSpec, type RuleNode, type RuleTree } from "./spec.js";
import type { RuleStore } from "./store.js";

/** Modules are full contracts since S4 (the S2 template `rule-module-clone-v1` was an EIP-1167 proxy; its rows keep that id). */
export const RULE_TEMPLATE_ID = "rule-module-v2";
const GAS_CAP = 15_000_000;
const GAS_MARGIN_PERCENT = 125n;
const FALLBACK_GAS = { create: 3_000_000, register: 600_000, poke: 3_000_000 } as const;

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
  name: "createModule" | "registerRule" | "armSchedule";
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
  /** `keccak256(abi.encode(vault, takeId, nodes))`: what the deployed module reports as `paramsHash()`. */
  paramsHash?: Hex;
  /** The module code hash the vault owner has to have approved. */
  codehash?: Hex;
  onchain: PrimitiveSpec[];
  offchain: KillCondition[];
  placements: Placement[];
  steps: InstallStep[];
  error?: string;
}

export interface RuleServiceDeps {
  env: Env;
  network: Network;
  /** The TakeVault the takes live on. */
  vault: Address;
  /** The deployed RuleModuleFactory. */
  factory: Address;
  rpc: Pick<HederaPublicClient, "getCode" | "readContract">;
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
  /** Overrides for the compile context (tests, a second feed). */
  compile?: Partial<Pick<CompileContext, "feeds" | "secondary" | "maxStalenessSec" | "feedDecimals">>;
  /** Repository root for the proof references stored with the module (default: cwd). */
  root?: string;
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

  /**
   * Where the module for this composition lives and the code hash the owner has to approve. The chain is the source of truth
   * (`factory.predict`, `factory.moduleCodehash`); with the factory unreachable they come from the forge artifacts (`npm run contracts:build`).
   */
  async function resolveModule(takeHex: Hex, nodes: readonly RuleNode[]): Promise<{ module: Address; codehash: Hex }> {
    try {
      const [module, codehash] = await Promise.all([
        deps.rpc.readContract({ address: factory, abi: ruleModuleFactoryAbi, functionName: "predict", args: [vaultAddress, takeHex, nodes.map(nodeArg)] }),
        deps.rpc.readContract({ address: factory, abi: ruleModuleFactoryAbi, functionName: "moduleCodehash" }),
      ]);
      return { module: getAddress(module as string), codehash: codehash as Hex };
    } catch (err) {
      if (!ruleArtifactsAvailable(root)) throw new Error(`the rule factory ${factory} could not be read (${err instanceof Error ? err.message : String(err)}) and there are no forge artifacts to compute from`);
      const artifacts = readRuleArtifacts(root);
      return {
        module: predictModuleAddress({ factory, initCodeHash: moduleInitCodeHash(artifacts, factory), vault: vaultAddress, takeId: takeHex, nodes }),
        codehash: moduleCodehash(artifacts, factory),
      };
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
      // a vault that could not price its holdings at open would make an on-chain drawdown fail closed forever
      drawdownOnchain: onVault ? onVault.entryComplete : true,
    };
    const compiled = compileKillConditions(conditions, ctx);
    const result: RuleInstallResult = { ...base, onchain: compiled.onchain, offchain: compiled.offchain, placements: compiled.placements };
    if (compiled.onchain.length === 0) return result;

    const tree = treeFor(compiled.onchain);
    const nodes = buildNodes(tree);
    const problems = validateNodes(nodes);
    if (problems.length > 0) return fail(`the compiled rule is invalid: ${problems.join("; ")}`, result);

    const takeHex = takeId as Hex;
    let planned: { module: Address; codehash: Hex };
    try {
      planned = await resolveModule(takeHex, nodes);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), result);
    }
    const { module, codehash } = planned;
    Object.assign(result, { tree, nodes, module, codehash, paramsHash: ruleParamsHash(vaultAddress, takeHex, nodes) });
    logger.info("rule module planned", { takeId, module, rule: describeTree(tree) });

    // The vault already has a rule: nothing to do (a retry, or an earlier run finished).
    if (onVault?.rule) {
      if (onVault.rule.toLowerCase() !== module.toLowerCase()) logger.warn("the take has a different rule module registered", { takeId, registered: onVault.rule, planned: module });
      return { ...result, status: "already_installed", module: onVault.rule };
    }

    const create: TxRequest = { target: factory, calldata: encodeCreateModule(vaultAddress, takeHex, nodes), value: "0" };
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
        const check = await verifyModule(module, vaultAddress, takeHex, result.paramsHash!);
        if (check) return failStep(result, createStep, check, false);
      }
    }

    // 2. register it on the vault (the vault checks the code hash against the owner's approval and the module's take id)
    const registerStep: InstallStep = { name: "registerRule", tx: register, status: "simulated" };
    result.steps.push(registerStep);
    const blocked = await gate(takeId, "registerRule", register);
    if (blocked) return failStep(result, registerStep, blocked);
    if (!live) {
      registerStep.detail = exists ? "not sent: dry run" : "not sent: dry run (the module does not exist yet, so the registration is not simulated)";
      // 3 (dry). the first HSS wake-up the module would book once registered (S4)
      result.steps.push({ name: "armSchedule", tx: { target: module, calldata: encodeArm(), value: "0" }, status: "simulated", detail: "not sent: dry run (the module needs an HBAR reserve to book; see RuleSchedule.MIN_RESERVE)" });
      return { ...result, status: "dry_run" };
    }
    const approved = await vault.ruleTemplateApproved(codehash).catch(() => false);
    if (!approved) return failStep(result, registerStep, `the vault owner has not approved the rule template code hash ${codehash} (approveRuleTemplate)`);
    const sent = await send(register, FALLBACK_GAS.register).catch((err: unknown) => err as Error);
    if (sent instanceof Error) return failStep(result, registerStep, `send outcome unknown (${sent.message}); the chain state decides on the next run`);
    registerStep.txId = sent.txId;
    if (!sent.success) return failStep(result, registerStep, `transaction ${sent.status}`);
    registerStep.status = "settled";

    const after = await takeOnVault(takeId);
    if (after?.rule?.toLowerCase() !== module.toLowerCase()) return failStep(result, registerStep, "the vault does not report the module as the take's rule after registerRule", false);

    // 3. record it
    await store.upsertModule({ address: module, takeId, codehash, templateId: RULE_TEMPLATE_ID, ...proofReferences(root) });
    const assigned = compiled.placements.flatMap((p, i) => (p.enforcement === "onchain" ? [{ id: stored[i]!.id, moduleAddress: module }] : []));
    await store.markOnchain(takeId, assigned);

    // 4. book the first HSS wake-up (S4). Best effort: the module is installed either way and the schedule keeper arms any module that has no
    //    live schedule, so a missing reserve or a busy second only delays the first self-poke.
    const armStep: InstallStep = { name: "armSchedule", tx: { target: module, calldata: encodeArm(), value: "0" }, status: "skipped", detail: "no scheduler configured: the schedule keeper arms it" };
    result.steps.push(armStep);
    if (deps.scheduler) {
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
    // The module's whole effect is `vault.exit(takeId, reason)`: gate that (a risk-reducing call), not the module address.
    const reason = seen.reason ?? RULE_REASON.priceCross;
    const effect: TxRequest = { target: vaultAddress, calldata: encodeExit(takeId as Hex, reason), value: "0" };
    const blocked = await gate(takeId, "exit", effect, true);
    if (blocked) return { ...base, status: "failed", module: seen.module, reason, error: blocked };
    if (!live) return { ...base, status: "dry_run", module: seen.module, reason };
    const tx: TxRequest = { target: seen.module, calldata: encodePoke(), value: "0" };
    const sim = await simulate(tx);
    if (!sim.ok) return { ...base, status: "failed", module: seen.module, reason, error: sim.error };
    try {
      const sent = await send(tx, FALLBACK_GAS.poke, sim.gas);
      if (!sent.success) return { ...base, status: "failed", module: seen.module, reason, txId: sent.txId, error: `transaction ${sent.status}` };
      await store.markTriggered(takeId);
      return { ...base, status: "poked", module: seen.module, reason, txId: sent.txId };
    } catch (err) {
      return { ...base, status: "failed", module: seen.module, reason, error: `send outcome unknown (${err instanceof Error ? err.message : String(err)})` };
    }
  }

  return { install, poke, inspect };
}
