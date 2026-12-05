// forge, halmos and slither as the factory runs them: spawned in a job's project directory with a scrubbed environment (no keys), plus
// parsers for what they print. The pipeline only sees `ToolRunner` (types.ts), so tests replace this file's `createToolRunner`.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { CommandResult, RunOptions, ToolRunner } from "./types.js";

const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE|MNEMONIC|PRIVATE|CREDENTIAL|SEED|DATABASE_URL|AUTH)/i;

/** The environment a tool runs with: the host's, minus anything that looks like a credential. Tools need none. */
export function scrubbedEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) if (v !== undefined && !SECRET_NAME.test(k)) out[k] = v;
  const home = homedir();
  const extra = [join(home, ".foundry", "bin"), join(home, ".local", "bin")].filter(existsSync);
  const pathKey = Object.keys(out).find((k) => k.toLowerCase() === "path") ?? "PATH";
  out[pathKey] = [...extra, out[pathKey] ?? ""].join(delimiter);
  out.COLUMNS = "1000";
  out.NO_COLOR = "1";
  return out;
}

const DEFAULT_TIMEOUT_MS = 30 * 60_000;

function run(command: string, args: readonly string[], cwd: string, options: RunOptions = {}): Promise<CommandResult> {
  const started = Date.now();
  return new Promise((resolveRun) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn(command, [...args], { cwd, env: scrubbedEnv(), stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveRun({ code: 127, stdout, stderr: `${stderr}\n${command}: ${err.message}`, durationMs: Date.now() - started });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code: code ?? 1, stdout, stderr, durationMs: Date.now() - started, ...(timedOut ? { timedOut } : {}) });
    });
  });
}

export function createToolRunner(): ToolRunner {
  let slitherVia: Promise<{ available: true; via: string } | { available: false; reason: string }> | undefined;
  const slitherCommand = async (): Promise<{ command: string; prefix: string[] } | undefined> => {
    const found = await (slitherVia ??= (async () => {
      const direct = await run("slither", ["--version"], process.cwd(), { timeoutMs: 60_000 });
      if (direct.code === 0) return { available: true as const, via: "slither (PATH)" };
      // `uv tool run` with no network access: only an already-installed slither-analyzer counts
      const viaUv = await run("uv", ["tool", "run", "--offline", "--from", "slither-analyzer", "slither", "--version"], process.cwd(), { timeoutMs: 120_000 });
      if (viaUv.code === 0) return { available: true as const, via: "uv tool run slither-analyzer" };
      return { available: false as const, reason: "slither is not on PATH and `uv tool run slither-analyzer` is not available (pip install slither-analyzer, or uv tool install slither-analyzer)" };
    })());
    if (!found.available) return undefined;
    return found.via.startsWith("uv") ? { command: "uv", prefix: ["tool", "run", "--offline", "--from", "slither-analyzer", "slither"] } : { command: "slither", prefix: [] };
  };
  return {
    forge: (args, cwd, options) => run("forge", args, cwd, options),
    halmos: (args, cwd, options) => run("halmos", args, cwd, options),
    async slither(args, cwd, options) {
      const cmd = await slitherCommand();
      if (!cmd) return { code: 127, stdout: "", stderr: "slither is not available", durationMs: 0 };
      return run(cmd.command, [...cmd.prefix, ...args], cwd, options);
    },
    async slitherAvailable() {
      await slitherCommand();
      return slitherVia!;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------------------------------------------------------------

export type HalmosVerdict = "PASS" | "FAIL" | "TIMEOUT" | "ERROR" | "SKIP";

export interface HalmosResult {
  test: string;
  verdict: HalmosVerdict;
  /** The counterexample text halmos printed under a FAIL (trimmed). */
  counterexample?: string;
}

const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, "");

/**
 * Per-test verdicts from halmos console output. Wrapped long signatures are re-joined (whitespace is normalised first), progress lines
 * that overwrite each other with `\r` are split, and the counterexample text that follows a FAIL is kept.
 */
export function parseHalmos(output: string): HalmosResult[] {
  const text = stripAnsi(output).replace(/\r(?!\n)/g, "\n");
  const flat = text.replace(/\s+/g, " ");
  const results: HalmosResult[] = [];
  const seen = new Set<string>();
  const re = /\[(PASS|FAIL|TIMEOUT|ERROR|SKIP)\] (\w+) ?\(/g;
  for (const m of flat.matchAll(re)) {
    const key = `${m[1]}:${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ test: m[2]!, verdict: m[1] as HalmosVerdict });
  }
  // counterexamples: the lines between a FAIL line and the next verdict / summary line in the original text
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /\[FAIL\] (\w+)/.exec(lines[i]!);
    if (!m) continue;
    const block: string[] = [];
    for (let j = i + 1; j < lines.length && !/^\s*\[(PASS|FAIL|TIMEOUT|ERROR|SKIP)\]|^Symbolic test result|^Running /.test(lines[j]!); j++) block.push(lines[j]!.trimEnd());
    const hit = results.find((r) => r.test === m[1] && r.verdict === "FAIL");
    if (hit && block.length > 0) hit.counterexample = block.join("\n").trim().slice(0, 4000);
  }
  return results;
}

export interface ForgeTestSummary {
  passed: number;
  failed: number;
  skipped: number;
  tests: { name: string; status: "passed" | "failed" | "skipped"; reason?: string }[];
}

/** `forge test --json`: `{ "<file>:<Contract>": { test_results: { "<sig>": { status, reason } } } }`, possibly after compiler chatter. */
export function parseForgeTest(output: string): ForgeTestSummary {
  const start = output.indexOf("{");
  const summary: ForgeTestSummary = { passed: 0, failed: 0, skipped: 0, tests: [] };
  if (start < 0) return summary;
  let json: Record<string, { test_results?: Record<string, { status?: string; reason?: string | null }> }>;
  try {
    json = JSON.parse(output.slice(start)) as typeof json;
  } catch {
    return summary;
  }
  for (const suite of Object.values(json)) {
    for (const [name, r] of Object.entries(suite.test_results ?? {})) {
      const status = r.status === "Success" ? "passed" : r.status === "Skipped" ? "skipped" : "failed";
      summary[status]++;
      summary.tests.push({ name, status, ...(r.reason ? { reason: r.reason } : {}) });
    }
  }
  summary.tests.sort((a, b) => a.name.localeCompare(b.name));
  return summary;
}

export type SlitherImpact = "High" | "Medium" | "Low" | "Informational" | "Optimization";

export interface SlitherFinding {
  check: string;
  impact: SlitherImpact;
  confidence: string;
  description: string;
  /** Source files of the elements, relative to the project, with their first line. */
  locations: { file: string; line?: number }[];
}

/** `slither --json`: `{ success, results: { detectors: [{ check, impact, confidence, description, elements: [...] }] } }`. */
export function parseSlither(json: string): SlitherFinding[] {
  let doc: { results?: { detectors?: { check: string; impact: string; confidence: string; description: string; elements?: { source_mapping?: { filename_relative?: string; lines?: number[] } }[] }[] } };
  try {
    doc = JSON.parse(json) as typeof doc;
  } catch {
    return [];
  }
  const out: SlitherFinding[] = [];
  for (const d of doc.results?.detectors ?? []) {
    const locations: SlitherFinding["locations"] = [];
    for (const e of d.elements ?? []) {
      const file = e.source_mapping?.filename_relative;
      if (!file) continue;
      const line = e.source_mapping?.lines?.[0];
      if (!locations.some((l) => l.file === file && l.line === line)) locations.push({ file, ...(line !== undefined ? { line } : {}) });
    }
    out.push({ check: d.check, impact: d.impact as SlitherImpact, confidence: d.confidence, description: d.description.trim().slice(0, 1200), locations });
  }
  return out;
}
