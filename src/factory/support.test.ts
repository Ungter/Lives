import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, type Hex } from "viem";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parseEnv } from "../config/env.js";
import { parseArgs } from "../rules/cli.js";
import { createMemoryFactoryStore, templateSkillId } from "./store.js";
import { createDryDeployer, createRpcDeployer, type DeployWallet } from "./deploy.js";
import { PER_TAKE_VARIANTS, applicableVariants, judgeVariant, renderStrengthHarness } from "./strength.js";
import { scrubbedEnv, parseForgeTest, parseHalmos, parseSlither } from "./tools.js";
import { runFactoryCommand, summarize, type FactoryCliContext } from "./cli.js";
import { SAMPLE_SPECS, TAKE_ID, FEED } from "./fixtures.js";
import { renderGate } from "./templates.js";
import { buildVerificationRequest, submitVerification } from "./ship.js";
import { treeFor } from "../rules/spec.js";
import { jobDirs, importClosure, prepareProject, relativeImports } from "./workdir.js";
import type { FactoryJobResult } from "./types.js";

const ROOT = process.cwd();
const tmp = mkdtempSync(join(tmpdir(), "factory-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("halmos / forge / slither output parsers", () => {
  it("halmos: verdicts, wrapped signatures, counterexamples", () => {
    const out = [
      "Running 3 tests for test/generated/PerTake.halmos.t.sol:PerTakeHalmos",
      "[PASS] check_L0_price_firesOnFreshCross(uint80,int256,uint256,uint80,uint256) (paths: 3, time: 4.33s, bounds: [])",
      "[FAIL] check_L0_price_neverFiresOnStale(uint80,int256,uint256,",
      "uint80,uint256) (paths: 4, time: 1.0s, bounds: [])",
      "Counterexample:",
      "    p_answer_int256 = 0x01",
      "    p_nowTs_uint256 = 0x0000000000000000000000000000000000000000000000000000000000000002",
      "[TIMEOUT] check_L1_health_firesBelowLevel(uint256) (paths: 1, time: 9.0s, bounds: [])",
      "Symbolic test result: 1 passed; 1 failed; time: 12s",
    ].join("\n");
    const results = parseHalmos(out);
    expect(results.map((r) => `${r.verdict}:${r.test}`)).toEqual(["PASS:check_L0_price_firesOnFreshCross", "FAIL:check_L0_price_neverFiresOnStale", "TIMEOUT:check_L1_health_firesBelowLevel"]);
    expect(results[1]!.counterexample).toContain("p_answer_int256 = 0x01");
    expect(parseHalmos("")).toEqual([]);
  });

  it("forge test --json after compiler chatter", () => {
    const json = JSON.stringify({ "test/a.t.sol:A": { test_results: { "test_a()": { status: "Success" }, "testFuzz_b(uint256)": { status: "Failure", reason: "property violated" } } } });
    const s = parseForgeTest(`Compiling...\nCompiler run successful\n${json}`);
    expect(s).toMatchObject({ passed: 1, failed: 1, skipped: 0 });
    expect(s.tests.find((t) => t.status === "failed")?.reason).toBe("property violated");
    expect(parseForgeTest("no json")).toMatchObject({ passed: 0, failed: 0 });
  });

  it("slither --json", () => {
    const json = JSON.stringify({ success: true, results: { detectors: [{ check: "reentrancy-no-eth", impact: "Medium", confidence: "Medium", description: "Reentrancy in X\n", elements: [{ source_mapping: { filename_relative: "src/rules/RuleSchedule.sol", lines: [125, 126] } }] }, { check: "solc-version", impact: "Informational", confidence: "High", description: "v", elements: [] }] } });
    const f = parseSlither(json);
    expect(f).toHaveLength(2);
    expect(f[0]).toMatchObject({ check: "reentrancy-no-eth", impact: "Medium", locations: [{ file: "src/rules/RuleSchedule.sol", line: 125 }] });
    expect(parseSlither("{not json")).toEqual([]);
  });

  it("tools run with a scrubbed environment: no credential-looking variable", () => {
    const env = scrubbedEnv({ PATH: "/bin", HOME: "/h", HEDERA_PRIVATE_KEY: "0x1", ANTHROPIC_API_KEY: "sk", DATABASE_URL: "x", FOO_TOKEN: "t", WALLET_SEED: "s", LANG: "C" });
    expect(Object.keys(env)).toEqual(expect.arrayContaining(["HOME", "LANG"]));
    for (const k of ["HEDERA_PRIVATE_KEY", "ANTHROPIC_API_KEY", "DATABASE_URL", "FOO_TOKEN", "WALLET_SEED"]) expect(env[k]).toBeUndefined();
  });
});

describe("job directories", () => {
  it("lives under .factory/<jobId> and rejects path tricks", () => {
    const d = jobDirs(ROOT, "20260101-abcd");
    expect(d.project.replace(/\\/g, "/")).toMatch(/\.factory\/20260101-abcd\/project$/);
    expect(() => jobDirs(ROOT, "../x")).toThrow();
    expect(() => jobDirs(ROOT, "a/b")).toThrow();
  });

  it("import closure follows relative imports only and copies just those files", () => {
    expect(relativeImports('import {A} from "./a.sol";\nimport "../b/c.sol";\nimport {X} from "forge-std/Test.sol";')).toEqual(["./a.sol", "../b/c.sol"]);
    const closure = importClosure(join(ROOT, "contracts"), ["src/rules/RuleModuleFactory.sol"]);
    expect(closure).toContain("src/rules/RuleModule.sol");
    expect(closure).toContain("src/rules/PriceCross.sol");
    expect(closure).not.toContain("src/TakeVault.sol");
  });

  it("a project copy keeps foundry.toml verbatim (the metadata hash in every runtime code depends on it) and carries no secrets", () => {
    const dirs = prepareProject({ repoRoot: ROOT, jobId: "support-test", copy: "closure", entries: ["src/rules/RuleModule.sol"], generated: {} });
    try {
      const copy = readFileSync(join(dirs.project, "foundry.toml"), "utf8");
      expect(copy).toBe(readFileSync(join(ROOT, "contracts", "foundry.toml"), "utf8"));
      expect(existsSync(join(dirs.project, ".env"))).toBe(false);
    } finally {
      rmSync(dirs.root, { recursive: true, force: true });
    }
  });
});

describe("deployer: nothing is sent without LIVE_TX=1 and an explicit live request", () => {
  const wallet = (): DeployWallet & { sent: unknown[] } => {
    const sent: unknown[] = [];
    return {
      sent,
      sendTransaction: async (tx) => (sent.push(tx), "0xabc" as Hex),
      waitForReceipt: async () => ({ status: "success", contractAddress: "0x00000000000000000000000000000000000d0de0" }),
    };
  };
  const creation = { kind: "creation" as const, initCode: "0x6001" as Hex };

  it("dry deployer never sends", async () => {
    expect(await createDryDeployer().deploy({ ...creation, dryRun: true })).toEqual({ dryRun: true });
    expect(await createDryDeployer().call({ target: "0x00000000000000000000000000000000000a11ce", calldata: "0x", value: "0" }, { dryRun: false })).toEqual({ dryRun: true });
  });

  it("dryRun, LIVE_TX unset, or no wallet: no transaction", async () => {
    const w = wallet();
    expect(await createRpcDeployer({ liveTx: true, wallet: w }).deploy({ ...creation, dryRun: true })).toEqual({ dryRun: true });
    expect(await createRpcDeployer({ liveTx: false, wallet: w }).deploy({ ...creation, dryRun: false })).toEqual({ dryRun: true });
    expect(await createRpcDeployer({ liveTx: true }).deploy({ ...creation, dryRun: false })).toEqual({ dryRun: true });
    expect(await createRpcDeployer({ liveTx: false, wallet: w }).call({ target: FEED, calldata: "0x12", value: "0" }, { dryRun: false })).toEqual({ dryRun: true });
    expect(w.sent).toEqual([]);
  });

  it("live: sends once and reports the address / a revert", async () => {
    const w = wallet();
    const live = createRpcDeployer({ liveTx: true, wallet: w });
    expect(await live.deploy({ ...creation, dryRun: false })).toMatchObject({ dryRun: false, txId: "0xabc", address: getAddress("0x00000000000000000000000000000000000d0de0") });
    expect(w.sent).toHaveLength(1);
    const reverting: DeployWallet = { sendTransaction: async () => "0x1" as Hex, waitForReceipt: async () => ({ status: "reverted" }) };
    expect((await createRpcDeployer({ liveTx: true, wallet: reverting }).deploy({ ...creation, dryRun: false })).error).toContain("reverted");
  });
});

describe("verification request (Sourcify / HashScan)", () => {
  it("builds the request offline from a forge artifact and its sources; sends only when asked", async () => {
    const project = join(tmp, "project");
    mkdirSync(join(project, "out", "X.sol"), { recursive: true });
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src", "X.sol"), "contract X {}");
    writeFileSync(join(project, "out", "X.sol", "X.json"), JSON.stringify({ metadata: { language: "Solidity", sources: { "src/X.sol": { keccak256: "0x1" } } } }));
    const request = buildVerificationRequest({ network: "testnet", address: FEED, project, file: "src/X.sol", name: "X" });
    expect(request).toMatchObject({ url: `https://sourcify.dev/server/v2/verify/metadata/296/${getAddress(FEED)}`, chainId: 296, submitted: false });
    expect(request.body.chain).toBe("296");
    expect(Object.keys(request.body.files).sort()).toEqual(["metadata.json", "src/X.sol"]);
    expect(buildVerificationRequest({ network: "mainnet", address: FEED, project, file: "src/X.sol", name: "X", baseUrl: "https://verify.test/" }).url).toBe(`https://verify.test/v2/verify/metadata/295/${getAddress(FEED)}`);
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"verificationId":"v1"}', { status: 202 }));
    expect(await submitVerification(request, fetchImpl as unknown as typeof fetch)).toMatchObject({ ok: true, status: 202 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // the v2 payload: the metadata as an object, the sources by path
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1].body))).toEqual({ metadata: { language: "Solidity", sources: { "src/X.sol": { keccak256: "0x1" } } }, sources: { "src/X.sol": "contract X {}" } });
  });
});

describe("strength check definitions", () => {
  const gate = renderGate({ tree: treeFor(SAMPLE_SPECS) });
  it("a harness contract per variant, each running the generated checkBroken_ properties", () => {
    const source = renderStrengthHarness(PER_TAKE_VARIANTS, gate.specHash);
    for (const v of PER_TAKE_VARIANTS) expect(source).toContain(`contract ${v.contract} is PerTakeBrokenChecks`);
    expect(source).toContain("return new BrokenLeaves(address(this), 4);");
  });

  it("covers the four defects of PROPOSAL 6.20 and a defect per non-price primitive", () => {
    const names = PER_TAKE_VARIANTS.map((v) => v.contract);
    for (const n of ["PerTakeBrokenAlwaysTriggered", "PerTakeBrokenFlippedComparison", "PerTakeBrokenIgnoresStaleness", "PerTakeBrokenExitsImmediately", "PerTakeBrokenTimeExclusive", "PerTakeBrokenHealthInclusive", "PerTakeBrokenDrawdownStrict"]) expect(names).toContain(n);
    expect(PER_TAKE_VARIANTS.filter((v) => v.expect === "pass").length).toBe(2);
  });

  it("a defect in a primitive the take does not use is not asked of its properties", () => {
    const timeOnly = renderGate({ tree: treeFor([SAMPLE_SPECS[2]!]) });
    const names = applicableVariants(timeOnly).map((v) => v.contract);
    expect(names).toContain("PerTakeBrokenTimeExclusive");
    expect(names).not.toContain("PerTakeBrokenFlippedComparison");
    expect(names).not.toContain("PerTakeBrokenHealthInclusive");
    expect(names).toContain("PerTakeBrokenAlwaysTriggered");
  });

  it("judging: a broken module needs a counterexample, the control needs every property", () => {
    const defect = { expect: "fail" as const, defect: "d" };
    expect(judgeVariant(defect, [{ test: "a", verdict: "PASS" }, { test: "b", verdict: "FAIL" }], 1).ok).toBe(true);
    expect(judgeVariant(defect, [{ test: "a", verdict: "PASS" }], 0).ok).toBe(false);
    expect(judgeVariant(defect, [{ test: "a", verdict: "TIMEOUT" }], 1).ok).toBe(false);
    const control = { expect: "pass" as const, defect: "none" };
    expect(judgeVariant(control, [{ test: "a", verdict: "PASS" }], 0, ["a"]).ok).toBe(true);
    expect(judgeVariant(control, [{ test: "a", verdict: "PASS" }], 0, ["a", "b"]).ok).toBe(false);
    expect(judgeVariant(control, [{ test: "a", verdict: "FAIL" }], 1).ok).toBe(false);
  });
});

describe("store", () => {
  it("template skills are keyed by code hash and shape: saving twice is one row", async () => {
    const store = createMemoryFactoryStore();
    const id = templateSkillId("0xabc", { kinds: ["priceCross"] });
    expect(id).toMatch(/^rule_template_[0-9a-f]{12}$/);
    expect(templateSkillId("0xabc", { kinds: ["timeAfter"] })).not.toBe(id);
    await store.saveTemplate({ id, codehash: "0xabc", definition: { a: 1 } });
    await store.saveTemplate({ id, codehash: "0xabc", definition: { a: 2 } });
    expect(store.templates.size).toBe(1);
    expect(store.templates.get(id)!.definition).toEqual({ a: 1 });
  });
});

describe("CLI", () => {
  const job = (over: Partial<FactoryJobResult> = {}): FactoryJobResult => ({ jobId: "j", takeId: TAKE_ID, path: "composition", variant: "exit", outcome: "dry_run", steps: [{ name: "compose", status: "passed", iteration: 0, durationMs: 1, detail: "x" }], iterations: 0, reports: { halmos: { path: "reports/halmos.json", hash: "sha256:aa" } }, dryRun: true, dir: ".factory/j", ...over });
  const ctx = (run: (spec: unknown) => Promise<FactoryJobResult>, env = parseEnv({})): { ctx: FactoryCliContext; printed: unknown[]; specs: unknown[] } => {
    const printed: unknown[] = [];
    const specs: unknown[] = [];
    return {
      printed,
      specs,
      ctx: {
        env,
        network: env.NETWORK,
        print: (v) => void printed.push(v),
        factory: async () => ({ run: async (spec) => (specs.push(spec), run(spec)) }),
        loadTake: async () => ({ conditions: [{ kind: "timeAfter", unix: 1_900_000_000 }], ids: ["7"] }),
      },
    };
  };

  it("--kill runs a dry composition job and prints the summary; the exit code follows the outcome", async () => {
    const c = ctx(async () => job());
    const code = await runFactoryCommand(parseArgs(["--kill", '[{"kind":"timeAfter","unix":1900000000}]']), c.ctx);
    expect(code).toBe(0);
    expect(c.specs[0]).toMatchObject({ path: "composition", dryRun: true, audit: false, variant: "exit" });
    expect((c.specs[0] as { takeId: string }).takeId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(c.printed[0]).toMatchObject({ outcome: "dry_run", hashes: { halmos: "sha256:aa" } });
    expect(await runFactoryCommand(parseArgs(["--kill", '[{"kind":"timeAfter","unix":1900000000}]']), ctx(async () => job({ outcome: "rejected", reason: "x", fallback: "offchain" })).ctx)).toBe(1);
    expect(await runFactoryCommand(parseArgs(["--kill", '[{"kind":"timeAfter","unix":1900000000}]']), ctx(async () => job({ outcome: "error", reason: "x" })).ctx)).toBe(2);
  });

  it("--free-form with --audit is a free-form, audited job; --dry wins over LIVE_TX", async () => {
    const live = parseEnv({ LIVE_TX: "1" });
    const c = ctx(async () => job({ path: "free_form" }), live);
    await runFactoryCommand(parseArgs(["--free-form", "exit when it gaps down", "--audit"]), c.ctx);
    expect(c.specs[0]).toMatchObject({ path: "free_form", freeForm: "exit when it gaps down", audit: true, dryRun: false });
    const dry = ctx(async () => job(), live);
    await runFactoryCommand(parseArgs(["--kill", "[]", "--dry"]), dry.ctx);
    expect(dry.specs[0]).toMatchObject({ dryRun: true });
  });

  it("--take loads the stored conditions and their row ids; no flag prints the usage", async () => {
    const c = ctx(async () => job());
    await runFactoryCommand(parseArgs(["--take", TAKE_ID]), c.ctx);
    expect(c.specs[0]).toMatchObject({ takeId: TAKE_ID, conditionIds: ["7"], conditions: [{ kind: "timeAfter" }] });
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await runFactoryCommand(parseArgs([]), c.ctx)).toBe(2);
    write.mockRestore();
  });

  it("summarize() carries the ship plan and states the off-chain fallback", () => {
    const s = summarize(job({ outcome: "rejected", reason: "halmos", fallback: "offchain" })) as { fallback: string; reason: string };
    expect(s.reason).toBe("halmos");
    expect(s.fallback).toContain("off-chain");
  });

  it("strength --list names every variant", async () => {
    const c = ctx(async () => job());
    expect(await runFactoryCommand(parseArgs(["strength", "--list"]), c.ctx)).toBe(0);
    expect(c.printed).toHaveLength(PER_TAKE_VARIANTS.length);
  });
});
