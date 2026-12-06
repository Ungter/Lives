import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, toFunctionSelector } from "viem";
import { afterAll, describe, expect, it } from "vitest";
import { createManualClock } from "../lib/clock.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createMemoryRuleStore } from "../rules/store.js";
import { treeFor } from "../rules/spec.js";
import type { KillCondition } from "../shared/schemas.js";
import { FEED, POOL, RULE_FACTORY, SAMPLE_CONDITIONS, SAMPLE_SPECS, TAKE_ID, VAULT } from "./fixtures.js";
import { createFactory, type FactoryDeps } from "./pipeline.js";
import { createMemoryFactoryStore } from "./store.js";
import { renderGate } from "./templates.js";
import type { AgentRequest, AgentRunner, CommandResult, DeployRequest, ForkSimulator, ModuleDeployer, ToolRunner } from "./types.js";

const ROOT = process.cwd();
const COMPILED_OUT = existsSync(join(ROOT, "contracts", "out", "RuleModule.sol", "RuleModule.json")) && existsSync(join(ROOT, "contracts", "out", "RuleModuleFactory.sol", "RuleModuleFactory.json"));
const gate = renderGate({ tree: treeFor(SAMPLE_SPECS) });
const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "", durationMs: 1 });

interface FakeOptions {
  buildFails?: boolean;
  failingTests?: string[];
  /** property id -> verdict (default PASS). Re-read on every run, so a test can "fix" it between iterations. */
  halmos?: () => Record<string, "PASS" | "FAIL" | "TIMEOUT">;
  slither?: "missing" | { check: string; impact: string; file: string }[];
  /** Writes `out/GeneratedRule.sol/...` on build (free-form). */
  freeFormArtifact?: boolean;
}

function fakeTools(options: FakeOptions = {}): ToolRunner & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async forge(args, cwd) {
      calls.push(`forge ${args.join(" ")}`);
      if (args[0] === "build") {
        if (options.buildFails) return { code: 1, stdout: "", stderr: "Error (7576): Undeclared identifier.", durationMs: 1 };
        if (COMPILED_OUT) for (const f of ["RuleModule.sol", "RuleModuleFactory.sol"]) cpSync(join(ROOT, "contracts", "out", f), join(cwd, "out", f), { recursive: true });
        if (options.freeFormArtifact) {
          mkdirSync(join(cwd, "out", "GeneratedRule.sol"), { recursive: true });
          writeFileSync(join(cwd, "out", "GeneratedRule.sol", "GeneratedRule.json"), JSON.stringify({ abi: [], bytecode: { object: "0x6001600055" }, deployedBytecode: { object: "0x6001600155", immutableReferences: {} }, metadata: { sources: {} } }));
        }
        return ok("compiled");
      }
      const failing = new Set(options.failingTests ?? []);
      const results = Object.fromEntries(gate.tests.map((t) => [`${t}()`, { status: failing.has(t) ? "Failure" : "Success", reason: failing.has(t) ? "property violated" : null }]));
      return ok(JSON.stringify({ "test/generated/PerTake.t.sol:PerTakeTest": { test_results: results } }));
    },
    async halmos() {
      calls.push("halmos");
      const verdicts = options.halmos?.() ?? {};
      const lines = gate.properties.map((p) => {
        const v = verdicts[p.id] ?? "PASS";
        return `[${v}] check_${p.id}(uint256) (paths: 1, time: 1.00s, bounds: [])${v === "FAIL" ? "\nCounterexample:\n    p_nowTs_uint256 = 0x01" : ""}`;
      });
      return { code: Object.values(verdicts).some((v) => v !== "PASS") ? 1 : 0, stdout: lines.join("\n"), stderr: "", durationMs: 1 };
    },
    async slither(args) {
      calls.push("slither");
      const out = args[args.indexOf("--json") + 1]!;
      const findings = options.slither === "missing" || !options.slither ? [] : options.slither;
      writeFileSync(out, JSON.stringify({ success: true, results: { detectors: findings.map((f) => ({ check: f.check, impact: f.impact, confidence: "High", description: `${f.check} finding`, elements: [{ source_mapping: { filename_relative: f.file, lines: [10] } }] })) } }));
      return ok();
    },
    async slitherAvailable() {
      return options.slither === "missing" ? { available: false, reason: "slither is not on PATH" } : { available: true, via: "fake" };
    },
  };
}

interface Rig {
  deps: FactoryDeps;
  rules: ReturnType<typeof createMemoryRuleStore>;
  store: ReturnType<typeof createMemoryFactoryStore>;
  hcs: ReturnType<typeof createMockHcsPublisher>;
  tools: ReturnType<typeof fakeTools>;
  deployed: DeployRequest[];
  calls: string[];
}

function rig(options: FakeOptions & { agent?: AgentRunner; fork?: ForkSimulator; liveTx?: boolean; maxFix?: number; approved?: boolean; registerFails?: boolean } = {}): Rig {
  const rules = createMemoryRuleStore({ [TAKE_ID]: SAMPLE_CONDITIONS });
  const store = createMemoryFactoryStore();
  const hcs = createMockHcsPublisher();
  const tools = fakeTools(options);
  const deployed: DeployRequest[] = [];
  const calls: string[] = [];
  const deployer: ModuleDeployer = {
    async deploy(request) {
      deployed.push(request);
      return request.dryRun ? { dryRun: true } : { dryRun: false, txId: "0.0.1@1.1", address: getAddress("0x00000000000000000000000000000000000d0de0") };
    },
    async call(tx, o) {
      calls.push(`${tx.target}:${tx.calldata.slice(0, 10)}:${o.dryRun ? "dry" : "live"}`);
      if (options.registerFails && !o.dryRun) return { dryRun: false, txId: "0.0.1@2.2", success: false, error: "CONTRACT_REVERT_EXECUTED" };
      return o.dryRun ? { dryRun: true } : { dryRun: false, txId: "0.0.1@2.2", success: true };
    },
  };
  const deps: FactoryDeps = {
    repoRoot: ROOT,
    network: "testnet",
    liveTx: options.liveTx ?? false,
    maxFixIterations: options.maxFix ?? 2,
    tools,
    deployer,
    rules,
    store,
    hcs,
    clock: createManualClock(Date.UTC(2026, 11, 5, 12, 0, 0)),
    compile: { feeds: { "HBAR/USD": { address: FEED } }, bonzoPool: POOL },
    ...(options.agent ? { agent: options.agent } : {}),
    ...(options.fork ? { fork: options.fork } : {}),
    approvals: { ruleTemplateApproved: async () => options.approved ?? true },
  };
  return { deps, rules, store, hcs, tools, deployed, calls };
}

const spec = (over: Record<string, unknown> = {}) => ({ takeId: TAKE_ID, conditions: SAMPLE_CONDITIONS, vault: VAULT, ruleFactory: RULE_FACTORY, ...over });
const stepNames = (r: { steps: { name: string; status: string }[] }) => r.steps.map((s) => `${s.name}:${s.status}`);
const created: string[] = [];
const run = async (r: Rig, over: Record<string, unknown> = {}) => {
  const result = await createFactory(r.deps).run(spec(over));
  created.push(result.dir);
  return result;
};
afterAll(() => {
  for (const dir of created) rmSync(join(ROOT, dir), { recursive: true, force: true });
});

describe("composition path", () => {
  it("runs every stage in order, skips the audit (pre-approved code hash), reports hashes, and ships a DRY run", async () => {
    const r = rig({ slither: [] });
    const result = await run(r);
    expect(result.outcome).toBe("dry_run");
    expect(stepNames(result)).toEqual(["compose:passed", "build:passed", "tests:passed", "halmos:passed", "slither:passed", "audit:skipped", "fork:skipped", "ship:passed"]);
    expect(result.steps.find((s) => s.name === "audit")!.detail).toContain("pre-approved");
    for (const key of ["build", "tests", "halmos", "slither", "ship"] as const) expect(result.reports[key]?.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    // the reports are on disk under .factory/<jobId>/reports
    expect(existsSync(join(ROOT, result.dir, "reports", "halmos.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(ROOT, result.dir, "reports", "halmos.json"), "utf8")).properties).toHaveLength(gate.properties.length);
    // dry: nothing sent, published or stored
    expect(r.deployed.every((d) => d.dryRun)).toBe(true);
    expect(r.calls).toEqual([]);
    expect(r.hcs.published).toHaveLength(0);
    expect(r.rules.modules.size).toBe(0);
    expect(r.store.templates.size).toBe(0);
    // the job itself is logged
    expect(r.store.jobs.get(result.jobId)?.outcome).toBe("dry_run");
  });

  it("a missing Slither is a skipped step with the reason, not a failure", async () => {
    const r = rig({ slither: "missing" });
    const result = await run(r);
    expect(result.outcome).toBe("dry_run");
    const step = result.steps.find((s) => s.name === "slither")!;
    expect(step.status).toBe("skipped");
    expect(step.detail).toContain("not on PATH");
  });

  it("Slither findings in the unchanged approved library do not block", async () => {
    const r = rig({ slither: [{ check: "reentrancy-no-eth", impact: "Medium", file: "src/rules/RuleSchedule.sol" }] });
    const result = await run(r);
    expect(result.outcome).toBe("dry_run");
    expect(JSON.parse(readFileSync(join(ROOT, result.dir, "reports", "slither.json"), "utf8")).approvedLibrary).toHaveLength(1);
  });

  it("Slither High/Medium findings in code that is not the approved library reject the job", async () => {
    const r = rig({ slither: [{ check: "arbitrary-send-eth", impact: "High", file: "src/generated/GeneratedRule.sol" }] });
    const result = await run(r);
    expect(result.outcome).toBe("rejected");
    expect(result.reason).toContain("arbitrary-send-eth");
  });

  it("a Halmos counterexample REJECTS the job: the conditions fall back to off-chain monitoring", async () => {
    const r = rig({ halmos: () => ({ L0_price_neverFiresOnStale: "FAIL" }), liveTx: true, slither: [] });
    const result = await run(r, { dryRun: false });
    expect(result.outcome).toBe("rejected");
    expect(result.fallback).toBe("offchain");
    expect(result.reason).toContain("check_L0_price_neverFiresOnStale: FAIL");
    expect(stepNames(result)).toContain("halmos:failed");
    expect(stepNames(result)).not.toContain("ship:passed");
    // not live-shipped, and the take's rows stay / become off-chain
    expect(r.deployed).toHaveLength(0);
    for (const c of await r.rules.conditions(TAKE_ID)) expect(c.enforcement).toBe("offchain");
  });

  it("a property with no verdict (a timeout) is not a pass", async () => {
    const r = rig({ halmos: () => ({ L1_health_unusablePoolNeverFires: "TIMEOUT" }) });
    const result = await run(r);
    expect(result.outcome).toBe("rejected");
    expect(result.reason).toContain("TIMEOUT");
  });

  it("a failing generated test or a build error rejects before the gate runs", async () => {
    const t = rig({ failingTests: ["test_L2_time_unit"] });
    const failed = await run(t);
    expect(failed.outcome).toBe("rejected");
    expect(failed.reason).toContain("test_L2_time_unit");
    expect(t.tools.calls).not.toContain("halmos");

    const b = rig({ buildFails: true });
    const broken = await run(b);
    expect(broken.outcome).toBe("rejected");
    expect(broken.steps.at(-1)).toMatchObject({ name: "build", status: "failed" });
  });

  it("only evidence conditions: nothing to build", async () => {
    const r = rig();
    const evidence: KillCondition[] = [{ kind: "evidence", convictionBelow: 0.2 }];
    const result = await run(r, { conditions: evidence });
    expect(result.outcome).toBe("nothing_to_do");
    expect(r.tools.calls).toEqual([]);
  });

  it("a rule the templates cannot express is rejected, never built", async () => {
    const r = rig();
    const result = await run(r, { conditions: [{ kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.00000001 }] });
    expect(result.outcome).toBe("rejected");
    expect(result.reason).toMatch(/can never fire|level/);
    expect(r.tools.calls).toEqual([]);
  });

  it("the fork simulation runs when available and a failure rejects; unavailable is a skip with the reason", async () => {
    const passing: ForkSimulator = { available: async () => ({ available: true }), simulate: async () => ({ steps: ["quiet", "fires"], passed: true }) };
    expect((await run(rig({ fork: passing }))).steps.find((s) => s.name === "fork")).toMatchObject({ status: "passed" });
    const failing: ForkSimulator = { available: async () => ({ available: true }), simulate: async () => ({ steps: [], passed: false, error: "poke made two calls" }) };
    const rejected = await run(rig({ fork: failing }));
    expect(rejected.outcome).toBe("rejected");
    expect(rejected.reason).toContain("poke made two calls");
    const absent: ForkSimulator = { available: async () => ({ available: false, reason: "anvil is not installed" }), simulate: async () => ({ steps: [], passed: true }) };
    expect((await run(rig({ fork: absent }))).steps.find((s) => s.name === "fork")).toMatchObject({ status: "skipped", detail: "anvil is not installed" });
  });

  it("never calls the paid audit, even when asked: a composition's code hash is pre-approved", async () => {
    let audits = 0;
    const agent: AgentRunner = { generate: async () => ({ ok: true, summary: "", files: [] }), audit: async () => (audits++, { ok: true, report: "", findings: [] }) };
    const result = await run(rig({ agent }), { audit: true });
    expect(result.outcome).toBe("dry_run");
    expect(audits).toBe(0);
  });
});

describe.skipIf(!COMPILED_OUT)("ship (needs contracts/out: npm run contracts:build)", () => {
  it("a dry run builds the deploy and registerRule transactions, the verification request and the RULE_DEPLOYED envelope without sending any", async () => {
    const r = rig();
    const result = await run(r);
    const ship = result.ship!;
    expect(ship.dryRun).toBe(true);
    expect(ship.module).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(ship.codehash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(ship.verification).toMatchObject({ submitted: false, chainId: 296 });
    expect(Object.keys(ship.verification!.body.files)).toContain("metadata.json");
    expect(ship.registerRule).toMatchObject({ dryRun: true });
    expect(ship.registerRule!.tx.target).toBe(VAULT);
    // scheduled checks: the reserve transfer and arm() are built, not sent
    expect(ship.fundReserve).toMatchObject({ dryRun: true, tx: { target: ship.module, calldata: "0x" } });
    expect(BigInt(ship.fundReserve!.tx.value)).toBeGreaterThanOrEqual(800_000_000n);
    expect(ship.arm).toMatchObject({ dryRun: true, tx: { target: ship.module } });
    expect(r.calls).toEqual([]);
    const env = ship.envelope as { type: string; hashes: Record<string, string>; body: Record<string, unknown> };
    expect(env.type).toBe("RULE_DEPLOYED");
    expect(Object.keys(env.hashes).sort()).toEqual(["codeHash", "halmosReportHash", "slitherReportHash", "testReportHash"]);
    expect(env.hashes.halmosReportHash).toBe(result.reports.halmos!.hash);
    expect(env.hashes.testReportHash).toBe(result.reports.tests!.hash);
    expect(env.body.module).toBe(ship.module);
    expect(env.body.audit).toContain("pre-approved");
    expect(r.hcs.published).toHaveLength(0);
  });

  it("LIVE_TX=1 and dryRun false: deploys, registers, publishes RULE_DEPLOYED with the four hashes, writes rows and saves the template as a skill", async () => {
    const r = rig({ liveTx: true, slither: [] });
    const result = await run(r, { dryRun: false, conditionIds: ["1", "2", "3", "4"] });
    expect(result.outcome).toBe("shipped");
    expect(r.deployed).toHaveLength(1);
    expect(r.deployed[0]).toMatchObject({ kind: "factoryCreate", dryRun: false });
    // registerRule, then the module's HBAR reserve (a plain transfer) and arm(): its first scheduled check
    expect(r.calls).toHaveLength(3);
    expect(r.calls[0]).toMatch(new RegExp(`^${VAULT}:`, "i"));
    expect(r.calls[1]).toBe(`${result.ship!.module}:0x:live`);
    expect(r.calls[2]).toBe(`${result.ship!.module}:${toFunctionSelector("arm()")}:live`);
    expect(result.ship!.checkIntervalSec).toBe(3600);
    expect(result.ship!.fundReserve).toMatchObject({ success: true, gasPriceSource: "fallback", hbarPerCheck: 2.6 });
    expect(result.ship!.arm).toMatchObject({ success: true });
    const [published] = r.hcs.ofType("RULE_DEPLOYED");
    expect(published).toBeDefined();
    expect(Object.keys(published!.hashes ?? {}).sort()).toEqual(["codeHash", "halmosReportHash", "slitherReportHash", "testReportHash"]);
    expect(published!.takeId).toBe(TAKE_ID);
    const row = await r.rules.moduleOf(TAKE_ID);
    expect(row).toMatchObject({ halmosHash: result.reports.halmos!.hash, testHash: result.reports.tests!.hash, factoryJobId: result.jobId });
    expect(row!.codeHash).toBe(result.ship!.codeHash);
    const conditions = await r.rules.conditions(TAKE_ID);
    expect(conditions.every((c) => c.enforcement === "onchain" && c.moduleAddress === row!.address)).toBe(true);
    expect([...r.store.templates.values()]).toHaveLength(1);
    expect([...r.store.templates.values()][0]).toMatchObject({ codehash: result.ship!.codehash, definition: { kinds: ["priceCross", "healthFactorBelow", "timeAfter", "drawdownBelow"] } });
  });

  it("LIVE_TX unset: even dryRun=false sends nothing", async () => {
    const r = rig({ liveTx: false });
    const result = await run(r, { dryRun: false });
    expect(result.outcome).toBe("dry_run");
    expect(r.deployed.every((d) => d.dryRun)).toBe(true);
    expect(r.hcs.published).toHaveLength(0);
  });

  it("a failed registerRule publishes no RULE_DEPLOYED and writes no rows", async () => {
    const r = rig({ liveTx: true, slither: [], registerFails: true });
    await run(r, { dryRun: false, conditionIds: ["1", "2", "3", "4"] });
    expect(r.calls).toHaveLength(1);
    expect(r.hcs.ofType("RULE_DEPLOYED")).toHaveLength(0);
    expect(r.rules.modules.size).toBe(0);
  });

  it("registration waits for the owner's approval of the code hash", async () => {
    const r = rig({ liveTx: true, approved: false });
    const result = await run(r, { dryRun: false });
    expect(result.outcome).toBe("error");
    expect(result.reason).toContain("approveRuleTemplate");
    expect(r.calls).toHaveLength(0);
    expect(r.rules.modules.size).toBe(0);
  });
});

describe("free-form path (Claude Agent SDK mocked: nothing paid)", () => {
  const writeContract = (req: AgentRequest): void => {
    mkdirSync(join(req.workdir, "src", "generated"), { recursive: true });
    writeFileSync(join(req.workdir, "src", "generated", "GeneratedRule.sol"), "// generated\n");
  };

  it("generates, then fixes a Halmos counterexample on the next iteration, and gives the agent the failure", async () => {
    const requests: AgentRequest[] = [];
    let broken = true;
    const agent: AgentRunner = {
      generate: async (req) => {
        requests.push(req);
        writeContract(req);
        if (req.mode === "fix") broken = false;
        return { ok: true, summary: "done", files: ["src/generated/GeneratedRule.sol"], costUsd: 0.01 };
      },
      audit: async () => ({ ok: true, report: "", findings: [] }),
    };
    const r = rig({ agent, halmos: (): Record<string, "FAIL"> => (broken ? { L0_price_neverFiresOnStale: "FAIL" } : {}), freeFormArtifact: true, slither: [] });
    const result = await run(r, { freeForm: "exit when HBAR is weak", path: "free_form" });
    expect(result.outcome).toBe("dry_run");
    expect(result.iterations).toBe(1);
    expect(requests.map((q) => q.mode)).toEqual(["generate", "fix"]);
    expect(requests[1]!.failures?.[0]).toMatchObject({ step: "halmos" });
    expect(requests[1]!.failures![0]!.output).toContain("check_L0_price_neverFiresOnStale");
    expect(requests[0]!.interfaceSpec).toContain("constructor(address vault_, bytes32 takeId_, address[] memory feeds_, address pool_)");
    expect(stepNames(result).filter((s) => s.startsWith("halmos"))).toEqual(["halmos:failed", "halmos:passed"]);
    // the free-form code is deployed by creation, not through the factory
    expect(result.ship!.deploy).toBeDefined();
    expect(r.deployed[0]!.kind).toBe("creation");
  });

  it("is rejected when the fix loop runs out (FACTORY_MAX_FIX_ITERATIONS)", async () => {
    let calls = 0;
    const agent: AgentRunner = { generate: async (req) => (calls++, writeContract(req), { ok: true, summary: "", files: [] }), audit: async () => ({ ok: true, report: "", findings: [] }) };
    const r = rig({ agent, maxFix: 2, halmos: () => ({ L1_health_firesBelowLevel: "FAIL" }), freeFormArtifact: true, slither: [] });
    const result = await run(r, { freeForm: "x", path: "free_form" });
    expect(result.outcome).toBe("rejected");
    expect(result.fallback).toBe("offchain");
    expect(calls).toBe(3); // the first attempt and two fixes
    expect(result.reason).toContain("after 2 fix iteration");
  });

  it("restores the gate's files after the agent touched them (it cannot weaken a property)", async () => {
    const agent: AgentRunner = {
      generate: async (req) => {
        writeContract(req);
        writeFileSync(join(req.workdir, "test", "generated", "PerTakeProps.sol"), "// the agent deleted every property\n");
        return { ok: true, summary: "", files: [] };
      },
      audit: async () => ({ ok: true, report: "", findings: [] }),
    };
    const r = rig({ agent, freeFormArtifact: true, slither: [] });
    const result = await run(r, { freeForm: "x", path: "free_form" });
    expect(readFileSync(join(ROOT, result.dir, "project", "test", "generated", "PerTakeProps.sol"), "utf8")).toBe(renderGate({ tree: treeFor(SAMPLE_SPECS), mode: "freeForm" }).props);
  });

  it("slither is required for generated code: its absence rejects at once", async () => {
    const agent: AgentRunner = { generate: async (req) => (writeContract(req), { ok: true, summary: "", files: [] }), audit: async () => ({ ok: true, report: "", findings: [] }) };
    const r = rig({ agent, slither: "missing", freeFormArtifact: true });
    const result = await run(r, { freeForm: "x", path: "free_form" });
    expect(result.outcome).toBe("rejected");
    expect(result.reason).toContain("slither is required");
  });

  it("needs an agent runner", async () => {
    const result = await run(rig(), { freeForm: "x", path: "free_form" });
    expect(result.outcome).toBe("error");
    expect(result.reason).toContain("Claude Agent SDK");
  });

  it("the paid audit runs only with --audit (or FACTORY_AUDIT) and High/Medium findings go back to the agent", async () => {
    let audits = 0;
    const agent: AgentRunner = {
      generate: async (req) => (writeContract(req), { ok: true, summary: "", files: [] }),
      audit: async () => {
        audits++;
        return audits === 1 ? { ok: true, report: "# report\n[H-1] Anyone can exit", findings: [{ severity: "high", title: "Anyone can exit" }] } : { ok: true, report: "# clean", findings: [] };
      },
    };
    const none = await run(rig({ agent, freeFormArtifact: true, slither: [] }), { freeForm: "x", path: "free_form" });
    expect(none.steps.find((s) => s.name === "audit")).toMatchObject({ status: "skipped" });
    expect(audits).toBe(0);

    const r = rig({ agent, freeFormArtifact: true, slither: [] });
    const result = await run(r, { freeForm: "x", path: "free_form", audit: true });
    expect(result.outcome).toBe("dry_run");
    expect(audits).toBe(2);
    expect(result.iterations).toBe(1);
    expect(result.reports.audit?.hash).toMatch(/^sha256:/);
    expect((result.ship!.envelope as { hashes: Record<string, string> }).hashes.auditReportHash).toBe(result.reports.audit!.hash);
  });
});
