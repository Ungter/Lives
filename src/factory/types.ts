// Types and ports of the contract factory (PROPOSAL 6.8). Every effect of a job goes through a port, so the pipeline runs against mocks in
// tests and against real forge / halmos / slither, the Claude Agent SDK subprocess and the JSON-RPC sender in production.
import type { Address, Hex } from "viem";
import type { KillCondition, Network, TxRequest } from "../shared/schemas.js";
import type { RuleNode, RuleTree } from "../rules/spec.js";

/** Which of PROPOSAL's two generation paths a job takes. */
export type FactoryPath = "composition" | "free_form";
export type GateVariant = "exit" | "deleverage";

export type StepName = "compose" | "generate" | "build" | "tests" | "halmos" | "slither" | "audit" | "fork" | "ship";
export type StepStatus = "passed" | "failed" | "skipped";

export interface StepRecord {
  name: StepName;
  status: StepStatus;
  /** Why it was skipped / what failed, one line. */
  detail?: string;
  /** Path of the step's report, relative to the job directory. */
  report?: string;
  /** `hashJson` / `hashBytes` of the report file. */
  hash?: string;
  /** Fix-loop iteration the step ran in (0 = first). */
  iteration: number;
  durationMs: number;
}

export interface FactoryJobSpec {
  /** The take the module protects (bytes32 hex). */
  takeId: string;
  /** The take's kill conditions; the on-chain ones become the rule, the rest stay with the watcher. */
  conditions: readonly KillCondition[];
  /** `kill_conditions.id` of each condition (same order), so a shipped module marks exactly those rows on-chain. */
  conditionIds?: readonly string[];
  path?: FactoryPath;
  /** Free-form: what the module has to do, in words (the agent's brief). */
  freeForm?: string;
  /** The S7 variant (a fired health rule deleverages instead of exiting). */
  variant?: GateVariant;
  /** Run the paid audit (`--audit` / FACTORY_AUDIT=1). Composition jobs never audit (their code hash is pre-approved). */
  audit?: boolean;
  /** Default true: ship nothing unless LIVE_TX=1 and `dryRun === false`. */
  dryRun?: boolean;
  network?: Network;
  /** The TakeVault the module registers on (needed to predict the module address and to build registerRule). */
  vault?: Address;
  /** The factory the composition path creates the module through. */
  ruleFactory?: Address;
  /** The take's user (skills row owner is global, kept for the report). */
  userId?: string;
  /**
   * Seconds between the module's scheduled self-checks (its `pokeInterval`, part of the module's identity). Default: the factory's
   * `checkIntervalFor(takeId)` (the take's intake choice, else the profile's), else 3600.
   */
  checkIntervalSec?: number;
  /** The thesis horizon (days): sizes the module's HBAR reserve (a timeAfter deadline wins). */
  horizonDays?: number;
}

export interface ReportRef {
  /** Relative to the job directory. */
  path: string;
  hash: string;
}

export type JobOutcome =
  /** Deployed and registered (LIVE_TX=1, dryRun false). */
  | "shipped"
  /** Everything verified; the ship step only built the transactions. */
  | "dry_run"
  /** A gate failed: the take's conditions stay off-chain (`kill_conditions.enforcement = 'offchain'`). */
  | "rejected"
  /** No on-chain condition: nothing to build. */
  | "nothing_to_do"
  /** The pipeline itself failed (tool missing, crash). */
  | "error";

export interface FactoryJobResult {
  jobId: string;
  takeId: string;
  path: FactoryPath;
  variant: GateVariant;
  outcome: JobOutcome;
  /** Why a job was rejected or errored. */
  reason?: string;
  steps: StepRecord[];
  /** Fix-loop iterations used (free-form only). */
  iterations: number;
  reports: Partial<Record<"build" | "tests" | "halmos" | "slither" | "audit" | "fork" | "ship", ReportRef>>;
  dryRun: boolean;
  rule?: { tree: RuleTree; nodes: RuleNode[]; offchain: KillCondition[] };
  /** Filled by the ship step. */
  ship?: ShipResult;
  /** On a reject: the conditions fall back to off-chain monitoring. */
  fallback?: "offchain";
  dir: string;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------------------------------------------------------------

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut?: boolean;
}

export interface RunOptions {
  timeoutMs?: number;
}

/** forge / halmos / slither, run in a job's project directory with no secrets in the environment. */
export interface ToolRunner {
  forge(args: readonly string[], cwd: string, options?: RunOptions): Promise<CommandResult>;
  halmos(args: readonly string[], cwd: string, options?: RunOptions): Promise<CommandResult>;
  slither(args: readonly string[], cwd: string, options?: RunOptions): Promise<CommandResult>;
  /** Whether slither can run (PATH or `uv tool run`); the reason when not. */
  slitherAvailable(): Promise<{ available: true; via: string } | { available: false; reason: string }>;
}

export interface AgentFailure {
  step: "build" | "tests" | "halmos" | "slither" | "audit";
  /** The failing test / property / finding, one line each. */
  summary: string[];
  /** Raw tool output (trimmed): counterexamples, compiler errors. */
  output: string;
}

export interface AgentRequest {
  mode: "generate" | "fix";
  /** The job's project directory (the only place the agent may read and write). */
  workdir: string;
  /** What the module has to do. */
  brief: string;
  /** The structured kill conditions the module must enforce (JSON text). */
  conditions: string;
  /** The constructor convention the gate's fixed harness deploys the module with. */
  interfaceSpec: string;
  /** Fix mode: what failed in the last iteration. */
  failures?: AgentFailure[];
  iteration: number;
  maxIterations: number;
}

export interface AgentResult {
  ok: boolean;
  summary: string;
  /** Files the agent wrote (relative to workdir). */
  files: string[];
  costUsd?: number;
  error?: string;
}

export interface AuditRequest {
  /** A directory holding ONLY the contracts to audit and `.claude/skills/solidity-auditor`. */
  workdir: string;
  files: string[];
}

export interface AuditFinding {
  severity: "high" | "medium" | "low" | "info";
  title: string;
  location?: string;
  description?: string;
}

export interface AuditResult {
  ok: boolean;
  /** The auditor's full report (markdown). */
  report: string;
  findings: AuditFinding[];
  costUsd?: number;
  error?: string;
}

/** The Claude Agent SDK, behind a JSON contract (tools/factory-agent). */
export interface AgentRunner {
  generate(request: AgentRequest): Promise<AgentResult>;
  audit(request: AuditRequest): Promise<AuditResult>;
}

export interface ForkSimulationInput {
  /** The built project directory (artifacts in out/). */
  project: string;
  tree: RuleTree;
  nodes: RuleNode[];
  variant: GateVariant;
  /** The module's check interval (seconds): the composition module is created with it. */
  checkIntervalSec: number;
  /** Free-form: the contract to deploy instead of the factory's module. */
  freeForm?: { artifact: string; contract: string };
}

export interface ForkReport {
  /** What the simulation did, one line each. */
  steps: string[];
  passed: boolean;
  /** The module the simulation deployed on the fork and what it did to the take. */
  detail?: Record<string, unknown>;
  error?: string;
}

/** The local anvil fork (src/fork). */
export interface ForkSimulator {
  available(): Promise<{ available: true } | { available: false; reason: string }>;
  simulate(input: ForkSimulationInput): Promise<ForkReport>;
}

export interface DeployRequest {
  /** What is sent: a call to the module factory (composition) or a contract creation. */
  kind: "factoryCreate" | "creation";
  /** `factoryCreate`: the transaction. `creation`: undefined. */
  tx?: TxRequest;
  /** `creation`: init code (creation bytecode + constructor arguments). */
  initCode?: Hex;
  gas?: number;
  dryRun: boolean;
}

export interface DeployResult {
  dryRun: boolean;
  txId?: string;
  /** The deployed (or, in a dry run, predicted) address. */
  address?: Address;
  error?: string;
}

/** The JSON-RPC sender abstraction: deploys through the relay with the operator key, only when LIVE_TX=1 and not a dry run. */
export interface ModuleDeployer {
  deploy(request: DeployRequest): Promise<DeployResult>;
  /** A call to the vault / module (registerRule): same gating as the executor's sender. */
  call(tx: TxRequest, options: { dryRun: boolean; gas?: number }): Promise<{ dryRun: boolean; txId?: string; success?: boolean; error?: string }>;
}

export interface SourcifyFile {
  path: string;
  content: string;
}

/** A Sourcify / HashScan verification request, built in a dry run and sent only live. */
export interface VerificationRequest {
  url: string;
  chainId: number;
  address: Address;
  body: { address: string; chain: string; files: Record<string, string>; chosenContract?: string };
  /** `submitted` only when sent; a dry run builds the request and sends nothing. */
  submitted: boolean;
}

export interface ShipResult {
  dryRun: boolean;
  /** Where the module is (predicted in a dry run). */
  module?: Address;
  /** keccak256 of the module's runtime code: what the vault's `approveRuleTemplate` compares. */
  codehash?: Hex;
  /** sha256 of the same code: what RULE_DEPLOYED carries as `hashes.code`. */
  codeHash?: string;
  deploy?: DeployResult;
  verification?: VerificationRequest;
  registerRule?: { tx: TxRequest; txId?: string; success?: boolean; dryRun: boolean; error?: string };
  /** The module's check interval (seconds). */
  checkIntervalSec?: number;
  /** The HBAR reserve the deployer sends the module for its scheduled checks (planned in a dry run). */
  fundReserve?: { tx: TxRequest; txId?: string; success?: boolean; dryRun: boolean; error?: string; reserveHbar: number; checksToFund: number; checks: number; upfrontHbar: number; hbarPerCheck: number; perDay: number; capped: boolean; gasPriceSource: "rpc" | "fallback" };
  /** `arm()`: the module books its first scheduled check. */
  arm?: { tx: TxRequest; txId?: string; success?: boolean; dryRun: boolean; error?: string };
  hcs?: { type: "RULE_DEPLOYED"; topicId?: string; seq?: number; dryRun?: boolean; error?: string };
  skillId?: string;
  /** The RULE_DEPLOYED envelope as built (published only on a live run). */
  envelope?: Record<string, unknown>;
  rows: { ruleModule: boolean; killConditions: number; skill: boolean };
  notes: string[];
}
