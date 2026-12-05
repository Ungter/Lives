// The factory agent: runs the Claude Agent SDK for one job and prints ONE result line. JSON contract (see src/factory/agent.ts):
//   stdin   {"op":"generate"|"audit","workdir":"<abs>","prompt":"...","model":"...","maxTurns":40,"maxBudgetUsd":5}
//   stdout  FACTORY_RESULT {"ok":true,"summary":"...","files":[...],"costUsd":0.12,"report":"..."}   (last line; everything else is logs)
// The sandbox is tools/factory-agent/policy.mjs: forge/halmos/slither only (generate), file operations inside `workdir`, no network, no
// keys in the environment. The `solidity-auditor` skill is loaded from <workdir>/.claude/skills with settingSources ['project'] (audit).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { decideTool, sandboxEnv, toolsFor } from "./policy.mjs";

const RESULT = "FACTORY_RESULT ";

function emit(result) {
  process.stdout.write(`\n${RESULT}${JSON.stringify(result)}\n`);
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "out" || name === "cache" || name === "lib" || name === "node_modules") continue;
      out.push(...listFiles(full, base));
    } else out.push(relative(base, full).split(sep).join("/"));
  }
  return out;
}

async function main() {
  const job = JSON.parse(readFileSync(0, "utf8"));
  const mode = job.op === "audit" ? "audit" : "generate";
  const workdir = resolve(job.workdir);
  const before = new Set(listFiles(workdir));
  const { query } = await import("@anthropic-ai/claude-agent-sdk");

  const canUseTool = async (toolName, input) => {
    const verdict = decideTool({ toolName, input, workdir, mode });
    return verdict.ok ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: verdict.message };
  };

  const options = {
    cwd: workdir,
    model: job.model,
    maxTurns: job.maxTurns ?? 40,
    ...(job.maxBudgetUsd ? { maxBudgetUsd: job.maxBudgetUsd } : {}),
    tools: toolsFor(mode),
    // nothing is pre-approved: every tool call goes through canUseTool
    allowedTools: [],
    disallowedTools: ["WebFetch", "WebSearch", ...(mode === "audit" ? [] : ["Task", "Agent"])],
    permissionMode: "default",
    canUseTool,
    // skills load only when settingSources includes 'project' (the skill sits in <workdir>/.claude/skills)
    settingSources: mode === "audit" ? ["project"] : [],
    env: sandboxEnv(process.env),
    persistSession: false,
    systemPrompt: job.system,
  };

  let summary = "";
  let costUsd;
  let error;
  for await (const message of query({ prompt: job.prompt, options })) {
    if (message.type === "result") {
      costUsd = message.total_cost_usd;
      if (message.subtype === "success") summary = String(message.result ?? "");
      else error = `agent stopped: ${message.subtype}`;
    }
  }
  const files = listFiles(workdir).filter((f) => !before.has(f));
  const report = mode === "audit" ? summary : undefined;
  emit({ ok: error === undefined, summary: mode === "audit" ? "" : summary.slice(0, 4000), files, ...(costUsd !== undefined ? { costUsd } : {}), ...(report !== undefined ? { report } : {}), ...(error ? { error } : {}) });
}

main().catch((err) => {
  emit({ ok: false, summary: "", files: [], error: err instanceof Error ? err.message : String(err) });
  process.exitCode = 1;
});
