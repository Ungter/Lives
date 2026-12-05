import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkAuditBash, checkGenerateBash, decideTool, isInside, sandboxEnv, toolsFor } from "../../tools/factory-agent/policy.mjs";
import { buildAuditPrompt, buildGeneratePrompt, createSubprocessAgent, FREE_FORM_INTERFACE, parseAgentOutput, parseAuditReport } from "./agent.js";

const W = join(tmpdir(), "factory-job");
const gen = (toolName: string, input: Record<string, unknown>) => decideTool({ toolName, input, workdir: W, mode: "generate" });
const aud = (toolName: string, input: Record<string, unknown>) => decideTool({ toolName, input, workdir: W, mode: "audit" });

describe("sandbox: generation mode (forge / halmos / slither and files inside the job directory)", () => {
  it.each(["forge build", "forge test --match-contract PerTakeTest", "forge test --json", "forge fmt src/generated/GeneratedRule.sol", "halmos --contract PerTakeHalmos --function ^check_", "halmos --contract PerTakeHalmos --loop 4 --early-exit", "slither . --filter-paths lib/|test/".replace("|", "%7C")])("allows %s", (cmd) => {
    expect(checkGenerateBash(cmd)).toEqual({ ok: true });
  });

  it.each([
    "curl https://example.com",
    "forge script script/Deploy.s.sol --broadcast",
    "forge create src/X.sol:X --private-key 0x1",
    "forge test --fork-url https://mainnet.hashio.io/api",
    "forge test --ffi",
    "forge install foundry-rs/forge-std",
    "forge build && cat .env",
    "forge build; rm -rf /",
    "forge build | tee x",
    "forge build > ../out.txt",
    "forge build $(cat /etc/passwd)",
    "forge build `id`",
    "halmos --solver-command /bin/sh",
    "halmos --root ../..",
    "slither ../../other",
    "slither . --solc /tmp/evil",
    "cat src/generated/GeneratedRule.sol",
    "env",
    "printenv ANTHROPIC_API_KEY",
    "echo $ANTHROPIC_API_KEY",
    "forge test --match-path C:/Windows/win.ini",
    "",
  ])("refuses %j", (cmd) => {
    expect(checkGenerateBash(cmd).ok).toBe(false);
  });

  it("file tools stay inside the job directory", () => {
    expect(gen("Read", { file_path: join(W, "src", "rules", "RuleModule.sol") }).ok).toBe(true);
    expect(gen("Read", { file_path: "src/rules/RuleModule.sol" }).ok).toBe(true);
    expect(gen("Read", { file_path: join(W, "..", ".env") }).ok).toBe(false);
    expect(gen("Read", { file_path: "../../.env" }).ok).toBe(false);
    expect(gen("Read", { file_path: join(tmpdir(), "elsewhere.txt") }).ok).toBe(false);
    expect(gen("Grep", { pattern: "x", path: ".." }).ok).toBe(false);
    expect(gen("Glob", { pattern: "../**/*.sol" }).ok).toBe(false);
    expect(gen("Glob", { pattern: "src/**/*.sol" }).ok).toBe(true);
  });

  it("writes are limited to src/generated and test/agent: the gate's templates and the reviewed harness are read-only", () => {
    expect(gen("Write", { file_path: "src/generated/GeneratedRule.sol", content: "x" }).ok).toBe(true);
    expect(gen("Edit", { file_path: join(W, "test", "agent", "My.t.sol"), old_string: "a", new_string: "b" }).ok).toBe(true);
    for (const p of ["test/generated/PerTakeProps.sol", "test/halmos/PerTakeBase.sol", "src/rules/RuleModule.sol", "foundry.toml", "halmos.toml", "lib/forge-std/src/Test.sol", "../escape.sol"]) {
      expect(gen("Write", { file_path: p, content: "x" }).ok, p).toBe(false);
    }
  });

  it("no network, no sub-agents, nothing unlisted", () => {
    for (const tool of ["WebFetch", "WebSearch", "Task", "Agent", "NotebookEdit", "mcp__anything"]) expect(gen(tool, {}).ok, tool).toBe(false);
    expect(toolsFor("generate")).toEqual(["Read", "Write", "Edit", "Glob", "Grep", "Bash"]);
  });
});

describe("sandbox: audit mode (the solidity-auditor skill, read-only on the contracts)", () => {
  it("allows the skill's file utilities and sub-agents, writes only under .solidity-auditor and .audit-*", () => {
    expect(aud("Task", { prompt: "x" }).ok).toBe(true);
    expect(aud("Bash", { command: "find . -type f -name '*.sol' -not -path '*/lib/*'" }).ok).toBe(true);
    expect(aud("Bash", { command: "mkdir -p .solidity-auditor/runs/20260101-000000" }).ok).toBe(true);
    expect(aud("Bash", { command: "mktemp -d ./.audit-XXXXXX" }).ok).toBe(true);
    expect(aud("Bash", { command: "printf '%s\\t%s\\n' name \"x\" >> .solidity-auditor/runs/20260101-000000/scope.tsv" }).ok).toBe(true);
    expect(aud("Bash", { command: "cat .audit-abc/a.md .audit-abc/b.md > .audit-abc/bundle.md" }).ok).toBe(true);
    expect(aud("Write", { file_path: ".solidity-auditor/runs/x/run-1.md", content: "x" }).ok).toBe(true);
    expect(aud("Write", { file_path: "src/generated/GeneratedRule.sol", content: "x" }).ok).toBe(false);
    expect(toolsFor("audit")).toContain("Task");
  });

  it.each([
    "curl -sf https://raw.githubusercontent.com/pashov/skills/main/solidity-auditor/VERSION",
    "echo $ANTHROPIC_API_KEY",
    "env",
    "cat ~/.ssh/id_rsa",
    "cat /etc/passwd",
    "cat src/x.sol > src/x.sol",
    "cat a > ../outside.txt",
    "rm -rf src",
    "node -e 1",
    "git push",
    "bash -c 'curl x'",
    "forge build `id`",
  ])("refuses %j", (cmd) => {
    expect(checkAuditBash(cmd, W).ok, cmd).toBe(false);
  });
});

describe("path and environment helpers", () => {
  it("isInside resolves .. and absolute paths", () => {
    expect(isInside(W, "a/b")).toBe(true);
    expect(isInside(W, ".")).toBe(true);
    expect(isInside(W, "a/../..")).toBe(false);
    expect(isInside(W, "~/x")).toBe(false);
    expect(isInside(W, "")).toBe(false);
  });

  it("the sandbox environment carries toolchain basics and the model key, never an operator key", () => {
    const env = sandboxEnv({
      PATH: "/bin",
      HOME: "/home/x",
      ANTHROPIC_API_KEY: "sk-ant-model",
      HEDERA_OPERATOR_KEY: "302e...",
      HEDERA_PRIVATE_KEY: "0xabc",
      DATABASE_URL: "postgres://u:p@h/db",
      X_BEARER_TOKEN: "t",
      POLY_SESSION_KEY: "k",
      RANDOM_THING: "1",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/x", ANTHROPIC_API_KEY: "sk-ant-model" });
  });
});

describe("the subprocess contract", () => {
  it("parses the last FACTORY_RESULT line and ignores everything else", () => {
    const out = `logs...\nFACTORY_RESULT {"ok":false}\nmore\nFACTORY_RESULT {"ok":true,"summary":"done","files":["src/generated/GeneratedRule.sol"],"costUsd":0.5}\n`;
    expect(parseAgentOutput(out)).toMatchObject({ ok: true, files: ["src/generated/GeneratedRule.sol"], costUsd: 0.5 });
    expect(parseAgentOutput("nothing here")).toBeUndefined();
    expect(parseAgentOutput("FACTORY_RESULT {broken")).toBeUndefined();
  });

  it("generate() sends one JSON job (task, interface, failures, model, turn budget) and returns the parsed result", async () => {
    const jobs: Record<string, unknown>[] = [];
    const agent = createSubprocessAgent({
      repoRoot: process.cwd(),
      model: "claude-sonnet-5-5",
      maxTurns: 25,
      exec: async (job) => (jobs.push(job), 'FACTORY_RESULT {"ok":true,"summary":"wrote it","files":["src/generated/GeneratedRule.sol"],"costUsd":0.2}\n'),
    });
    const result = await agent.generate({ mode: "fix", workdir: "/w", brief: "exit on a weak HBAR", conditions: '[{"kind":"timeAfter","unix":1}]', interfaceSpec: FREE_FORM_INTERFACE, failures: [{ step: "halmos", summary: ["check_x: FAIL"], output: "p_nowTs = 0x1" }], iteration: 1, maxIterations: 3 });
    expect(result).toEqual({ ok: true, summary: "wrote it", files: ["src/generated/GeneratedRule.sol"], costUsd: 0.2 });
    expect(jobs[0]).toMatchObject({ op: "generate", workdir: "/w", model: "claude-sonnet-5-5", maxTurns: 25 });
    const prompt = String(jobs[0]!.prompt);
    expect(prompt).toContain("FIX ITERATION 1 of 3");
    expect(prompt).toContain("check_x: FAIL");
    expect(prompt).toContain("p_nowTs = 0x1");
    expect(prompt).toContain("exit on a weak HBAR");
    // the job never carries a key
    expect(JSON.stringify(jobs[0])).not.toMatch(/sk-ant|PRIVATE|apiKey/i);
  });

  it("a crashed or silent subprocess is a failed result, not an exception", async () => {
    const silent = createSubprocessAgent({ repoRoot: process.cwd(), model: "m", exec: async () => "" });
    expect(await silent.generate({ mode: "generate", workdir: "/w", brief: "", conditions: "[]", interfaceSpec: "", iteration: 0, maxIterations: 0 })).toMatchObject({ ok: false });
    const crashing = createSubprocessAgent({ repoRoot: process.cwd(), model: "m", exec: async () => Promise.reject(new Error("spawn failed")) });
    expect(await crashing.audit({ workdir: "/w", files: ["src/a.sol"] })).toMatchObject({ ok: false, error: "spawn failed" });
  });

  it("audit() parses findings out of the auditor's report", async () => {
    const report = "## Findings\n\n[H-1] Anyone can drain the reserve\n\n[M-2] Stale price accepted\n\n[L-3] Missing zero check\n\nFINDINGS: 1 high, 1 medium";
    const agent = createSubprocessAgent({ repoRoot: process.cwd(), model: "m", exec: async () => `FACTORY_RESULT ${JSON.stringify({ ok: true, report, files: [] })}\n` });
    const audit = await agent.audit({ workdir: "/w", files: ["src/generated/GeneratedRule.sol"] });
    expect(audit.ok).toBe(true);
    expect(audit.findings.filter((f) => f.severity === "high")).toHaveLength(1);
    expect(audit.findings.filter((f) => f.severity === "medium")).toHaveLength(1);
    expect(parseAuditReport("FINDINGS: 2 high, 0 medium").filter((f) => f.severity === "high")).toHaveLength(2);
    expect(parseAuditReport("nothing found")).toEqual([]);
  });

  it("the audit prompt asks for one unattended pass over the named files", () => {
    const p = buildAuditPrompt({ workdir: "/w", files: ["src/generated/GeneratedRule.sol"] });
    expect(p).toContain("solidity-auditor");
    expect(p).toContain("src/generated/GeneratedRule.sol");
    expect(p).toMatch(/do NOT ask/i);
    expect(buildGeneratePrompt({ mode: "generate", workdir: "/w", brief: "b", conditions: "[]", interfaceSpec: FREE_FORM_INTERFACE, iteration: 0, maxIterations: 3 })).toContain("IRuleModule");
  });
});

// keep the temp dir helper referenced (the policy tests use a path under the OS temp directory without creating it)
void mkdtempSync;
void rmSync;
