// The contract factory pipeline (PROPOSAL 6.8 flowchart): Generate -> Verify -> Ship and record, as one job with injectable ports.
//
//   compose   kill conditions -> rule primitives (src/rules/compile.ts) -> the gate's fixed templates are filled (templates.ts)
//   generate  free-form only: the Claude Agent SDK subprocess writes src/generated/GeneratedRule.sol in the job's project copy
//   build     forge build
//   tests     generated unit + fuzz tests (forge test)
//   halmos    the per-take gate: every generated property must PASS (the LLM never writes them)
//   slither   High/Medium findings in code the factory did not take from the approved library block; missing slither = skipped (composition)
//   audit     pashov solidity-auditor through the SDK; only with --audit / FACTORY_AUDIT=1 and only for free-form code (a composition's code
//             hash is pre-approved)
//   fork      simulation on the local anvil fork when available, else skipped with the reason
//   ship      deploy, verification request, registerRule, RULE_DEPLOYED, rows, skill (dry unless LIVE_TX=1 and dryRun false)
// A free-form job whose build, tests, gate or Slither fail goes back to the agent (at most FACTORY_MAX_FIX_ITERATIONS times). A composition
// that fails any check, and a free-form job that runs out of iterations, is REJECTED: its conditions fall back to off-chain monitoring
// (`kill_conditions.enforcement = 'offchain'`).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { sha256Hex, hashBytes, hashJson } from "../lib/hash.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Address } from "viem";
import { buildNodes, treeFor, validateNodes, describeTree, type PrimitiveSpec, type RuleNode, type RuleTree } from "../rules/spec.js";
import { compileKillConditions, type CompileContext, type Placement } from "../rules/compile.js";
import type { RuleStore } from "../rules/store.js";
import type { Clock, HcsPublisher, PolicyEngine } from "../shared/ports.js";
import type { Network } from "../shared/schemas.js";
import { FREE_FORM_CONTRACT, FREE_FORM_PATH, GENERATED_DIR, TemplateError, renderGate, type RenderedGate } from "./templates.js";
import { FREE_FORM_INTERFACE, prepareAuditDir } from "./agent.js";
import { createDryDeployer } from "./deploy.js";
import { ship, type ShipDeps } from "./ship.js";
import type { FactoryStore } from "./store.js";
import { parseForgeTest, parseHalmos, parseSlither, type SlitherFinding } from "./tools.js";
import { FACTORY_DIR, importClosure, jobDirs, prepareProject, type JobDirs } from "./workdir.js";
import type {
  AgentFailure,
  AgentRunner,
  FactoryJobResult,
  FactoryJobSpec,
  ForkSimulator,
  GateVariant,
  ModuleDeployer,
  ReportRef,
  StepName,
  StepRecord,
  ToolRunner,
} from "./types.js";
import { DEFAULT_CHECK_INTERVAL_SEC } from "../rules/cost.js";

export interface FactoryDeps {
  repoRoot: string;
  network: Network;
  /** LIVE_TX=1. Without it every job ends in a dry run. */
  liveTx: boolean;
  /** FACTORY_MAX_FIX_ITERATIONS. */
  maxFixIterations: number;
  /** FACTORY_AUDIT=1: audit free-form code even without `--audit`. */
  auditDefault?: boolean;
  tools: ToolRunner;
  agent?: AgentRunner;
  fork?: ForkSimulator;
  deployer?: ModuleDeployer;
  rules?: RuleStore;
  store?: FactoryStore;
  hcs?: Pick<HcsPublisher, "publish">;
  policy?: PolicyEngine;
  approvals?: ShipDeps["approvals"];
  sourcifyUrl?: string;
  fetchImpl?: typeof fetch;
  /** Overrides of the compile context (feeds, bonzo pool, staleness), as in the rule service. */
  compile?: Partial<Omit<CompileContext, "network">>;
  clock?: Clock;
  logger?: Logger;
  /** Per-tool timeouts. */
  timeouts?: { build?: number; tests?: number; halmos?: number; slither?: number };
  /** A take's check interval when the job spec names none: the take's intake choice, else the profile's (src/factory/cli.ts). Default 3600. */
  checkIntervalFor?(takeId: string): Promise<number>;
  /** Scheduled checks: eth_gasPrice for the reserve, RULE_RESERVE_MAX_HBAR, the runtime's rule-module set for the policy decoder. */
  gasPrice?: ShipDeps["gasPrice"];
  reserveMaxHbar?: number;
  knownModules?: Set<string>;
}

export interface Factory {
  run(spec: FactoryJobSpec): Promise<FactoryJobResult>;
}

interface VerifyOutcome {
  ok: boolean;
  /** Nothing the agent can fix (a tool is missing). */
  fatal?: boolean;
  failures: AgentFailure[];
}

const tail = (text: string, max = 6000): string => (text.length > max ? `…${text.slice(-max)}` : text);
const APPROVED_DIRS = ["src/rules/", "src/libraries/", "src/interfaces/"] as const;

export function createFactory(deps: FactoryDeps): Factory {
  const logger = deps.logger ?? createLogger("factory");
  const clock = deps.clock ?? systemClock;
  const deployer = deps.deployer ?? createDryDeployer();

  async function run(spec: FactoryJobSpec): Promise<FactoryJobResult> {
    const path = spec.path ?? (spec.freeForm ? "free_form" : "composition");
    const variant: GateVariant = spec.variant ?? "exit";
    const dryRun = spec.dryRun !== false || !deps.liveTx;
    const startedAt = new Date(clock.now()).toISOString();
    const stamp = startedAt.replace(/[-:T]/g, "").slice(0, 14);
    const jobId = `${stamp}-${hashJson({ takeId: spec.takeId, path, variant, at: startedAt, conditions: spec.conditions }).slice(7, 15)}`;
    const dirs = jobDirs(deps.repoRoot, jobId);
    mkdirSync(dirs.reports, { recursive: true });
    const result: FactoryJobResult = { jobId, takeId: spec.takeId, path, variant, outcome: "error", steps: [], iterations: 0, reports: {}, dryRun, dir: relative(deps.repoRoot, dirs.root).split("\\").join("/") };
    const skipped: Record<string, string> = {};
    const freeForm = path === "free_form";
    /** Filled by the compose step; every later step runs only after it. */
    let gate!: RenderedGate;

    const writeReport = (name: string, content: unknown, ext: "json" | "txt" | "md"): ReportRef => {
      const file = `${name}.${ext}`;
      const text = typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`;
      writeFileSync(join(dirs.reports, file), text);
      return { path: `reports/${file}`, hash: typeof content === "string" ? hashBytes(content) : hashJson(content as never) };
    };
    const record = (name: StepName, status: StepRecord["status"], iteration: number, startedAt: number, extra: { detail?: string; report?: ReportRef } = {}): void => {
      result.steps.push({ name, status, iteration, durationMs: Date.now() - startedAt, ...(extra.detail ? { detail: extra.detail } : {}), ...(extra.report ? { report: extra.report.path, hash: extra.report.hash } : {}) });
    };
    const finish = async (outcome: FactoryJobResult["outcome"], reason?: string): Promise<FactoryJobResult> => {
      result.outcome = outcome;
      if (reason) result.reason = reason;
      if (outcome === "rejected") {
        result.fallback = "offchain";
        if (!dryRun && deps.rules) await deps.rules.markOffchain(spec.takeId).catch((err: unknown) => logger.warn("markOffchain failed", { takeId: spec.takeId, error: String(err) }));
      }
      writeFileSync(join(dirs.root, "job.json"), `${JSON.stringify({ spec: { ...spec, conditions: spec.conditions }, result }, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
      await deps.store?.recordJob(result).catch((err: unknown) => logger.warn("factory job not recorded", { jobId, error: String(err) }));
      logger.info("factory job", { jobId, takeId: spec.takeId, path, outcome, reason });
      return result;
    };

    try {
      // ---- compose ----
      let t0 = Date.now();
      let checkIntervalSec = spec.checkIntervalSec ?? DEFAULT_CHECK_INTERVAL_SEC;
      if (spec.checkIntervalSec === undefined && deps.checkIntervalFor) {
        checkIntervalSec = await deps.checkIntervalFor(spec.takeId).catch((err: unknown) => {
          logger.warn("check interval unreadable: using the default", { takeId: spec.takeId, error: String(err) });
          return DEFAULT_CHECK_INTERVAL_SEC;
        });
      }
      const compiled = compileKillConditions(spec.conditions, { network: deps.network, ...deps.compile });
      if (compiled.onchain.length === 0 && !freeForm) {
        record("compose", "passed", 0, t0, { detail: "no kill condition can be enforced on-chain: the watcher keeps all of them" });
        return await finish("nothing_to_do", "no on-chain kill condition");
      }
      let tree: RuleTree | undefined;
      let nodes: RuleNode[] = [];
      if (compiled.onchain.length > 0) {
        tree = treeFor(compiled.onchain);
        nodes = buildNodes(tree);
        const problems = validateNodes(nodes);
        if (problems.length > 0) {
          record("compose", "failed", 0, t0, { detail: `the compiled rule is invalid: ${problems.join("; ")}` });
          return await finish("rejected", `invalid rule: ${problems.join("; ")}`);
        }
        result.rule = { tree, nodes, offchain: compiled.offchain };
      }
      try {
        gate = renderGate({ ...(tree ? { tree } : {}), mode: freeForm ? "freeForm" : "composition", variant, checkIntervalSec });
      } catch (err) {
        if (!(err instanceof TemplateError)) throw err;
        record("compose", "failed", 0, t0, { detail: err.message });
        return await finish("rejected", err.message);
      }
      record("compose", "passed", 0, t0, { detail: tree ? `${describeTree(tree)}; ${gate.properties.length} properties, ${gate.tests.length} tests` : `no on-chain condition: structural properties only (${gate.properties.length})` });

      // ---- project copy ----
      const generated: Record<string, string> = {
        [`${GENERATED_DIR}/PerTakeProps.sol`]: gate.props,
        [`${GENERATED_DIR}/PerTake.halmos.t.sol`]: gate.halmos,
        [`${GENERATED_DIR}/PerTake.t.sol`]: gate.foundry,
      };
      // (+ the factory, whose artifact the ship step reads, and the feed mock the fork simulation deploys)
      const entries = [`${GENERATED_DIR}/PerTake.halmos.t.sol`, `${GENERATED_DIR}/PerTake.t.sol`, "src/rules/RuleModuleFactory.sol", "test/mocks/MockFeed.sol", ...(variant === "deleverage" ? ["src/rules/DeleverageRuleModule.sol", "src/rules/DeleverageRuleModuleFactory.sol"] : [])];
      const prepare = (): JobDirs =>
        prepareProject({
          repoRoot: deps.repoRoot,
          jobId,
          copy: freeForm ? "full" : "closure",
          entries,
          generated,
        });
      prepare();
      const project = dirs.project;
      const rewriteGate = (): void => {
        // the gate's files are the pipeline's: whatever an agent did to them is undone before every run
        for (const [file, text] of Object.entries(generated)) {
          mkdirSync(dirname(join(project, file)), { recursive: true });
          writeFileSync(join(project, file), text);
        }
      };

      const maxFix = freeForm ? deps.maxFixIterations : 0;
      const wantAudit = spec.audit === true || deps.auditDefault === true;
      let failures: AgentFailure[] = [];
      let verified = false;
      for (let iteration = 0; iteration <= maxFix; iteration++) {
        result.iterations = iteration;
        if (freeForm) {
          t0 = Date.now();
          if (!deps.agent) {
            record("generate", "failed", iteration, t0, { detail: "no agent runner configured (tools/factory-agent, ANTHROPIC_API_KEY)" });
            return await finish("error", "free-form generation needs the Claude Agent SDK runner");
          }
          const out = await deps.agent.generate({
            mode: iteration === 0 ? "generate" : "fix",
            workdir: project,
            brief: spec.freeForm ?? "implement the kill conditions",
            conditions: JSON.stringify(spec.conditions),
            interfaceSpec: FREE_FORM_INTERFACE,
            ...(iteration > 0 ? { failures } : {}),
            iteration,
            maxIterations: maxFix,
          });
          rewriteGate();
          const report = writeReport(`generate-${iteration}`, { ok: out.ok, summary: out.summary, files: out.files, costUsd: out.costUsd ?? null, error: out.error ?? null }, "json");
          if (!out.ok) {
            record("generate", "failed", iteration, t0, { detail: out.error ?? "the agent reported failure", report });
            return await finish("error", `the agent failed: ${out.error ?? "unknown"}`);
          }
          record("generate", "passed", iteration, t0, { detail: `${out.files.length} files written`, report });
        }
        let verdict: VerifyOutcome = await verify(iteration);
        // the paid audit runs on code that passed everything else; High/Medium findings go back to the agent like any other failure
        if (verdict.ok && freeForm && wantAudit) verdict = await runAudit(iteration);
        if (verdict.ok) {
          verified = true;
          break;
        }
        failures = verdict.failures;
        if (verdict.fatal) return await finish("rejected", failures.map((f) => f.summary.join("; ")).join(" | "));
        logger.info("factory iteration failed", { jobId, iteration, failures: failures.map((f) => f.step) });
      }
      if (!verified) {
        const why = failures.map((f) => `${f.step}: ${f.summary.slice(0, 3).join("; ")}`).join(" | ");
        return await finish("rejected", freeForm ? `still failing after ${maxFix} fix iteration(s): ${why}` : why);
      }

      // ---- audit (free-form only, paid; ran inside the loop above) ----
      t0 = Date.now();
      if (!freeForm) {
        skipped.audit = "composition: the module's code hash is pre-approved (audited once)";
        record("audit", "skipped", result.iterations, t0, { detail: skipped.audit });
      } else if (!wantAudit) {
        skipped.audit = "not requested (--audit / FACTORY_AUDIT=1; the audit is paid)";
        record("audit", "skipped", result.iterations, t0, { detail: skipped.audit });
      }

      // ---- fork simulation ----
      t0 = Date.now();
      if (!deps.fork) {
        skipped.fork = "no fork simulator configured";
        record("fork", "skipped", result.iterations, t0, { detail: skipped.fork });
      } else {
        const avail = await deps.fork.available();
        if (!avail.available) {
          skipped.fork = avail.reason;
          record("fork", "skipped", result.iterations, t0, { detail: avail.reason });
        } else if (!tree) {
          skipped.fork = "no on-chain rule to simulate";
          record("fork", "skipped", result.iterations, t0, { detail: skipped.fork });
        } else {
          const sim = await deps.fork.simulate({ project, tree, nodes, variant, checkIntervalSec, ...(freeForm ? { freeForm: { artifact: join(project, "out", `${FREE_FORM_CONTRACT}.sol`, `${FREE_FORM_CONTRACT}.json`), contract: FREE_FORM_CONTRACT } } : {}) });
          const report = writeReport("fork", sim, "json");
          result.reports.fork = report;
          if (!sim.passed) {
            record("fork", "failed", result.iterations, t0, { detail: sim.error ?? "the simulation failed", report });
            return await finish("rejected", `fork simulation: ${sim.error ?? "failed"}`);
          }
          record("fork", "passed", result.iterations, t0, { detail: sim.steps.join("; "), report });
        }
      }

      // ---- ship ----
      t0 = Date.now();
      const shipSpec = { ...spec, path, variant, checkIntervalSec };
      const shipped = await ship(
        {
          jobId,
          spec: shipSpec,
          project,
          rule: { tree: tree!, nodes, onchain: compiled.onchain as PrimitiveSpec[], placements: compiled.placements as Placement[] },
          gate,
          reports: { ...(result.reports.tests ? { tests: result.reports.tests } : {}), ...(result.reports.halmos ? { halmos: result.reports.halmos } : {}), ...(result.reports.slither ? { slither: result.reports.slither } : {}), ...(result.reports.audit ? { audit: result.reports.audit } : {}) },
          skipped,
          iterations: result.iterations,
          dryRun,
        },
        {
          repoRoot: deps.repoRoot,
          network: deps.network,
          liveTx: deps.liveTx,
          deployer,
          ...(deps.rules ? { rules: deps.rules } : {}),
          ...(deps.store ? { store: deps.store } : {}),
          ...(deps.hcs ? { hcs: deps.hcs } : {}),
          ...(deps.policy ? { policy: deps.policy } : {}),
          ...(deps.approvals ? { approvals: deps.approvals } : {}),
          ...(deps.sourcifyUrl ? { sourcifyUrl: deps.sourcifyUrl } : {}),
          ...(deps.fetchImpl && !dryRun ? { fetchImpl: deps.fetchImpl } : {}),
          ...(deps.gasPrice ? { gasPrice: deps.gasPrice } : {}),
          ...(deps.reserveMaxHbar !== undefined ? { reserveMaxHbar: deps.reserveMaxHbar } : {}),
          ...(deps.knownModules ? { knownModules: deps.knownModules } : {}),
          clock,
          logger,
        },
      );
      result.ship = shipped;
      const shipReport = writeReport("ship", shipped, "json");
      result.reports.ship = shipReport;
      const shipFailed = shipped.deploy?.error || shipped.registerRule?.error;
      record("ship", shipFailed ? "failed" : "passed", result.iterations, t0, { detail: shipped.notes.join("; ") || (dryRun ? "dry run" : "shipped"), report: shipReport });
      if (shipFailed) return await finish("error", `ship: ${shipped.deploy?.error ?? shipped.registerRule?.error}`);
      return await finish(dryRun ? "dry_run" : "shipped");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error("factory job crashed", { jobId, error: message });
      return finish("error", message);
    }

    // ---------------------------------------------------------------------------------------------------------------------------
    async function verify(iteration: number): Promise<VerifyOutcome> {
      const project = dirs.project;
      const timeouts = deps.timeouts ?? {};

      // build
      let t = Date.now();
      const build = await deps.tools.forge(["build"], project, { timeoutMs: timeouts.build });
      const buildReport = writeReport("build", tail(`${build.stdout}\n${build.stderr}`, 20000), "txt");
      result.reports.build = buildReport;
      if (build.code !== 0) {
        record("build", "failed", iteration, t, { detail: `forge build exited ${build.code}`, report: buildReport });
        return { ok: false, failures: [{ step: "build", summary: ["forge build failed"], output: tail(`${build.stdout}\n${build.stderr}`) }] };
      }
      record("build", "passed", iteration, t, { report: buildReport });

      // generated unit + fuzz tests (and the agent's own tests under test/agent)
      t = Date.now();
      const forge = await deps.tools.forge(["test", "--json"], project, { timeoutMs: timeouts.tests });
      const summary = parseForgeTest(forge.stdout);
      const have = new Set(summary.tests.filter((x) => x.status === "passed").map((x) => x.name.split("(")[0]));
      const missing = gate.tests.filter((n) => !have.has(n));
      const testReport = writeReport("tests", { contract: "PerTakeTest", specHash: gate.specHash, passed: summary.passed, failed: summary.failed, skipped: summary.skipped, tests: summary.tests.map((x) => ({ name: x.name, status: x.status })) }, "json");
      result.reports.tests = testReport;
      if (summary.failed > 0 || missing.length > 0 || forge.code !== 0) {
        const lines = [...summary.tests.filter((x) => x.status === "failed").map((x) => `${x.name}: ${x.reason ?? "failed"}`), ...missing.map((n) => `${n}: no passing result`)];
        record("tests", "failed", iteration, t, { detail: lines.slice(0, 3).join("; ") || `forge test exited ${forge.code}`, report: testReport });
        return { ok: false, failures: [{ step: "tests", summary: lines.length > 0 ? lines : [`forge test exited ${forge.code}`], output: tail(`${forge.stdout}\n${forge.stderr}`) }] };
      }
      record("tests", "passed", iteration, t, { detail: `${summary.passed} passed`, report: testReport });

      // the per-take Halmos gate
      t = Date.now();
      const halmos = await deps.tools.halmos(["--contract", "PerTakeHalmos", "--function", "^check_"], project, { timeoutMs: timeouts.halmos });
      const verdicts = parseHalmos(`${halmos.stdout}\n${halmos.stderr}`);
      const byTest = new Map(verdicts.map((v) => [v.test, v]));
      const expected = gate.properties.map((p) => `check_${p.id}`);
      const bad = expected.filter((name) => byTest.get(name)?.verdict !== "PASS");
      const halmosReport = writeReport("halmos", { contract: "PerTakeHalmos", specHash: gate.specHash, properties: expected.map((name) => ({ test: name, verdict: byTest.get(name)?.verdict ?? "MISSING" })), ok: bad.length === 0 }, "json");
      writeFileSync(join(dirs.reports, "halmos.log"), tail(`${halmos.stdout}\n${halmos.stderr}`, 200_000));
      result.reports.halmos = halmosReport;
      if (bad.length > 0 || halmos.timedOut) {
        const lines = bad.map((name) => `${name}: ${byTest.get(name)?.verdict ?? "no verdict"}`);
        const counterexamples = bad.map((name) => `${name}\n${byTest.get(name)?.counterexample ?? ""}`).join("\n\n");
        record("halmos", "failed", iteration, t, { detail: `${bad.length} of ${expected.length} properties not proved: ${lines.slice(0, 3).join("; ")}`, report: halmosReport });
        return { ok: false, failures: [{ step: "halmos", summary: lines.length > 0 ? lines : ["halmos timed out"], output: tail(counterexamples || `${halmos.stdout}\n${halmos.stderr}`) }] };
      }
      record("halmos", "passed", iteration, t, { detail: `${expected.length} properties proved`, report: halmosReport });

      // slither
      t = Date.now();
      const available = await deps.tools.slitherAvailable();
      if (!available.available) {
        skipped.slither = available.reason;
        if (freeForm) {
          record("slither", "failed", iteration, t, { detail: `required for generated code: ${available.reason}` });
          return { ok: false, fatal: true, failures: [{ step: "slither", summary: [`slither is required for free-form code but is not available: ${available.reason}`], output: "" }] };
        }
        record("slither", "skipped", iteration, t, { detail: available.reason });
        return { ok: true, failures: [] };
      }
      delete skipped.slither;
      const slitherJson = join(dirs.reports, "slither.raw.json");
      const slither = await deps.tools.slither([".", "--filter-paths", "lib/|test/", "--exclude-dependencies", "--fail-none", "--json", slitherJson], project, { timeoutMs: timeouts.slither });
      // slither rebuilds with `forge clean` and `--skip ./test/**`, which removes the test artifacts the fork simulation deploys from
      await deps.tools.forge(["build"], project, { timeoutMs: timeouts.build });
      let findings: SlitherFinding[] = [];
      try {
        findings = parseSlither(readFileSync(slitherJson, "utf8"));
      } catch {
        if (slither.code !== 0) {
          record("slither", "failed", iteration, t, { detail: `slither exited ${slither.code} with no report` });
          return { ok: false, failures: [{ step: "slither", summary: [`slither exited ${slither.code}`], output: tail(`${slither.stdout}\n${slither.stderr}`) }] };
        }
      }
      const owned = (f: SlitherFinding): boolean => f.locations.length === 0 || f.locations.some((l) => !isApprovedSource(l.file));
      const high = findings.filter((f) => (f.impact === "High" || f.impact === "Medium") && owned(f));
      const approved = findings.filter((f) => (f.impact === "High" || f.impact === "Medium") && !owned(f));
      const slitherReport = writeReport(
        "slither",
        {
          via: available.via,
          total: findings.length,
          blocking: high.map((f) => ({ check: f.check, impact: f.impact, files: f.locations.map((l) => `${l.file}:${l.line ?? 0}`) })),
          approvedLibrary: approved.map((f) => ({ check: f.check, impact: f.impact, files: f.locations.map((l) => `${l.file}:${l.line ?? 0}`) })),
          lowOrInformational: findings.filter((f) => f.impact !== "High" && f.impact !== "Medium").length,
        },
        "json",
      );
      result.reports.slither = slitherReport;
      if (high.length > 0) {
        const lines = high.map((f) => `${f.impact} ${f.check} at ${f.locations.map((l) => `${l.file}:${l.line ?? 0}`).join(", ") || "?"}`);
        record("slither", "failed", iteration, t, { detail: lines.slice(0, 3).join("; "), report: slitherReport });
        return { ok: false, failures: [{ step: "slither", summary: lines, output: high.map((f) => f.description).join("\n\n") }] };
      }
      record("slither", "passed", iteration, t, { detail: `${findings.length} findings, none High/Medium outside the approved library (${approved.length} in it)`, report: slitherReport });
      return { ok: true, failures: [] };
    }

    function isApprovedSource(file: string): boolean {
      const normal = file.split("\\").join("/");
      if (!APPROVED_DIRS.some((d) => normal.startsWith(d))) return false;
      try {
        // approved only while the file is byte-for-byte the repository's own
        return sha256Hex(readFileSync(join(dirs.project, normal))) === sha256Hex(readFileSync(join(deps.repoRoot, "contracts", normal)));
      } catch {
        return false;
      }
    }

    async function runAudit(iteration: number): Promise<{ ok: boolean; failures: AgentFailure[] }> {
      const t = Date.now();
      if (!deps.agent) {
        record("audit", "failed", iteration, t, { detail: "no agent runner configured" });
        return { ok: false, failures: [{ step: "audit", summary: ["the audit needs the Claude Agent SDK runner"], output: "" }] };
      }
      const closure = importClosure(dirs.project, [FREE_FORM_PATH]).filter((f) => f.startsWith("src/") && !f.includes("/interfaces/"));
      const auditDir = join(dirs.root, "audit");
      prepareAuditDir(deps.repoRoot, auditDir, dirs.project, importClosure(dirs.project, [FREE_FORM_PATH]).filter((f) => f.startsWith("src/")));
      const out = await deps.agent.audit({ workdir: auditDir, files: closure });
      const report = writeReport("audit", out.report || out.error || "(no report)", "md");
      result.reports.audit = report;
      if (!out.ok) {
        record("audit", "failed", iteration, t, { detail: out.error ?? "the auditor produced no report", report });
        return { ok: false, failures: [{ step: "audit", summary: [out.error ?? "no report"], output: "" }] };
      }
      const blocking = out.findings.filter((f) => f.severity === "high" || f.severity === "medium");
      if (blocking.length > 0) {
        record("audit", "failed", iteration, t, { detail: `${blocking.length} High/Medium finding(s)`, report });
        return { ok: false, failures: [{ step: "audit", summary: blocking.map((f) => `${f.severity}: ${f.title}`), output: out.report }] };
      }
      record("audit", "passed", iteration, t, { detail: `${out.findings.length} finding(s), none High/Medium`, report });
      return { ok: true, failures: [] };
    }
  }

  return { run };
}

export { FACTORY_DIR };
export type { Address, StepName };
