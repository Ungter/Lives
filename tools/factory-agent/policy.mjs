// The sandbox of the factory agent (PROPOSAL 6.8 "Factory runtime"): what the Claude Agent SDK may do inside one job's directory.
//   generate mode  tools: forge / halmos / slither only (through Bash, with an allowlist of subcommands and flags), file reads inside the
//                  job directory, file writes only under src/generated/ and test/agent/ (the gate's templates in test/generated and the
//                  reviewed harness in test/halmos are read-only), no network tools, no sub-agents.
//   audit mode     the pashov solidity-auditor skill: read-only on the contracts, shell limited to the file utilities the skill uses, writes only
//                  under .solidity-auditor/ and .audit-*, sub-agents allowed (the skill spawns 12 of them), no network, no shell variables.
// No key is in the sandbox: the subprocess environment is built by `sandboxEnv`, which keeps only what a toolchain needs (+ the model key,
// which the allowlist makes unreachable from a tool call: no `env`, no `$VAR`, no reading outside the job directory).
// Pure functions: unit-tested from src/factory/agent-policy.test.ts.
import { isAbsolute, relative, resolve, sep } from "node:path";

const WRITE_ROOTS_GENERATE = ["src/generated/", "test/agent/"];
const WRITE_ROOTS_AUDIT = [".solidity-auditor/", ".audit-"];

const norm = (p) => p.split(sep).join("/");

/** True when `target` (absolute or relative to `workdir`) resolves inside `workdir`. */
export function isInside(workdir, target) {
  if (typeof target !== "string" || target.length === 0 || target.includes("\0")) return false;
  if (/^(~|\$|%)/.test(target)) return false;
  const root = resolve(workdir);
  const abs = resolve(root, target);
  const rel = relative(root, abs);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The path relative to the workdir with forward slashes ("" for the directory itself). */
export function relPath(workdir, target) {
  return norm(relative(resolve(workdir), resolve(resolve(workdir), target)));
}

const hasGlobEscape = (pattern) => typeof pattern === "string" && (pattern.includes("..") || /^([A-Za-z]:|\/|\\|~)/.test(pattern));

/** Paths a built-in file tool touches. */
export function pathsOf(toolName, input) {
  const out = [];
  const add = (v) => {
    if (typeof v === "string") out.push(v);
  };
  switch (toolName) {
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
      add(input.file_path);
      break;
    case "NotebookEdit":
      add(input.notebook_path);
      break;
    case "Glob":
    case "Grep":
    case "LS":
      add(input.path ?? ".");
      break;
    default:
      break;
  }
  return out;
}

const FORGE_SUBCOMMANDS = new Set(["build", "test", "fmt"]);
const FORGE_BLOCKED_FLAG = /(rpc|fork|ffi|private|keystore|mnemonic|etherscan|broadcast|ledger|trezor|account|sender|password|env-file|config-path)/i;
const HALMOS_FLAGS = new Set([
  "--contract", "--function", "--loop", "--depth", "--width", "--early-exit", "--solver-timeout-branching", "--solver-timeout-assertion",
  "--array-lengths", "--default-array-lengths", "--default-bytes-lengths", "--json-output", "--statistics", "--verbose", "-v", "--root",
  "--invariant-depth", "--solver-threads", "--no-status", "--storage-layout", "--cache-solver", "--print-failed-states", "--print-setup-states",
  "--print-full-model", "--solver-parallel", "--symbolic-jump", "--forge-build-out", "--match-contract", "--match-test", "--debug",
]);
const SLITHER_FLAGS = new Set(["--filter-paths", "--json", "--exclude-dependencies", "--detect", "--exclude", "--fail-none", "--exclude-informational", "--exclude-low", "--exclude-optimization", "--print", "--solc-remaps"]);

/** Characters that would let a "simple command" become something else. */
const SHELL_META = /[;&|`$<>\n\r\\(){}*?!"'#]/;

function looksLikePath(token) {
  return token.includes("/") || token.includes("\\") || /\.(sol|json|toml)$/.test(token) || token === "." || token === "..";
}

function badPathToken(token) {
  return isAbsolute(token) || /^[A-Za-z]:/.test(token) || token.startsWith("~") || token.split(/[\\/]/).includes("..");
}

/**
 * generate mode: `forge build|test|fmt`, `halmos ...`, `slither ...` and nothing else. No pipes, redirects, substitutions, quotes, globs,
 * chaining or variables; flags are allowlisted per tool; path-like arguments stay inside the job directory.
 */
export function checkGenerateBash(command) {
  if (typeof command !== "string" || command.trim() === "") return { ok: false, message: "empty command" };
  if (SHELL_META.test(command)) return { ok: false, message: "only a single plain command is allowed (no pipes, redirects, quotes, variables, globs or chaining)" };
  const tokens = command.trim().split(/\s+/);
  const [tool, ...args] = tokens;
  if (tool === "forge") {
    const sub = args[0];
    if (!FORGE_SUBCOMMANDS.has(sub ?? "")) return { ok: false, message: `forge ${sub ?? ""}: only forge build, forge test and forge fmt are allowed` };
    for (const a of args.slice(1)) {
      if (a.startsWith("-") && FORGE_BLOCKED_FLAG.test(a)) return { ok: false, message: `forge flag ${a} is not allowed` };
      if (!a.startsWith("-") && looksLikePath(a) && badPathToken(a)) return { ok: false, message: `path ${a} leaves the job directory` };
    }
    return { ok: true };
  }
  if (tool === "halmos" || tool === "slither") {
    const allowed = tool === "halmos" ? HALMOS_FLAGS : SLITHER_FLAGS;
    for (const a of args) {
      if (a.startsWith("-")) {
        const flag = a.split("=")[0];
        if (!allowed.has(flag)) return { ok: false, message: `${tool} flag ${flag} is not allowed` };
      } else if (looksLikePath(a) && badPathToken(a)) return { ok: false, message: `path ${a} leaves the job directory` };
    }
    return { ok: true };
  }
  return { ok: false, message: `${tool ?? ""}: only forge, halmos and slither may run` };
}

const AUDIT_COMMANDS = new Set(["find", "cat", "mktemp", "date", "awk", "printf", "mkdir", "cp", "mv", "wc", "sort", "grep", "head", "tail", "ls", "echo", "bash", "rm", "touch", "test", "true", "uniq", "tr", "cut", "basename", "dirname", "sed"]);
const AUDIT_DENIED_WORDS = /\b(curl|wget|nc|ncat|ssh|scp|python3?|node|npm|npx|env|printenv|export|set|declare|eval|exec|sudo|chmod|chown|git|docker|kill)\b/;

/** Splits a command line into simple commands at |, &&, ||, ; (outside of nothing fancy: quoting is not interpreted, so a quote that hides a separator is rejected). */
function simpleCommands(line) {
  return line.split(/\|\||&&|\||;|\n/).map((s) => s.trim()).filter(Boolean);
}

/** audit mode: the file utilities the solidity-auditor skill runs, inside the job directory, no network, no shell variables. */
export function checkAuditBash(command, workdir) {
  if (typeof command !== "string" || command.trim() === "") return { ok: false, message: "empty command" };
  if (command.includes("`")) return { ok: false, message: "backticks are not allowed" };
  if (/\$[A-Za-z_{]/.test(command)) return { ok: false, message: "shell variables are not allowed" };
  // an absolute or home path must stay inside the job directory
  for (const m of command.replace(/\/dev\/(null|stderr|stdout)/g, "").matchAll(/(?:^|\s)(~[^\s]*|\/[^\s]*|[A-Za-z]:[\\/][^\s]*)/g)) {
    const target = m[1];
    if (!isInside(workdir, target.replace(/^["']|["']$/g, ""))) return { ok: false, message: `path ${target} is outside the job directory` };
  }
  if (command.split(/\s+/).some((t) => t.split(/[\\/]/).includes(".."))) return { ok: false, message: "paths with .. are not allowed" };
  // substitutions $( ... ) are validated like commands of their own
  const inner = [...command.matchAll(/\$\(([^()]*)\)/g)].map((m) => m[1]);
  const flat = command.replace(/\$\(\([^)]*\)\)/g, "0").replace(/\$\([^()]*\)/g, "x");
  for (const part of [...simpleCommands(flat), ...inner.flatMap(simpleCommands)]) {
    const first = part.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, "").split(/\s+/)[0] ?? "";
    if (!AUDIT_COMMANDS.has(first)) return { ok: false, message: `${first}: not an allowed audit command` };
    if (AUDIT_DENIED_WORDS.test(part.replace(/^bash\s+\S*assemble\.sh/, ""))) return { ok: false, message: `${part.slice(0, 40)}: a denied utility` };
    if (first === "bash" && !/^bash\s+\S*assemble\.sh(\s|$)/.test(part)) return { ok: false, message: "bash may only run the skill's assemble.sh" };
    if (first === "rm" && /\s\.?\/?(src|test|lib|contracts)(\/|\s|$)/.test(` ${part} `)) return { ok: false, message: "rm of project directories is not allowed" };
  }
  // redirections only into the audit's own scratch directories
  for (const m of command.matchAll(/>{1,2}\s*([^\s&|;]+)/g)) {
    const target = m[1];
    if (/^\/dev\/(null|stderr|stdout)$/.test(target)) continue;
    const rel = relPath(workdir, target);
    if (!isInside(workdir, target) || !WRITE_ROOTS_AUDIT.some((r) => rel.startsWith(r) || rel.includes(`/${r}`) || rel.startsWith(r.replace(/\/$/, "")))) {
      return { ok: false, message: `redirect to ${target}: writes are limited to .solidity-auditor/ and .audit-*` };
    }
  }
  return { ok: true };
}

/**
 * The permission decision for one tool call. `mode` is "generate" or "audit".
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function decideTool({ toolName, input, workdir, mode }) {
  const writeRoots = mode === "audit" ? WRITE_ROOTS_AUDIT : WRITE_ROOTS_GENERATE;
  if (toolName === "WebFetch" || toolName === "WebSearch") return { ok: false, message: "no network access in the factory sandbox" };
  if (toolName === "Task" || toolName === "Agent") {
    return mode === "audit" ? { ok: true } : { ok: false, message: "no sub-agents while generating a contract" };
  }
  if (toolName === "Bash") {
    const verdict = mode === "audit" ? checkAuditBash(input.command, workdir) : checkGenerateBash(input.command);
    return verdict;
  }
  if (["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS"].includes(toolName)) {
    for (const p of pathsOf(toolName, input)) if (!isInside(workdir, p)) return { ok: false, message: `${p} is outside the job directory` };
    if (toolName === "Glob" && hasGlobEscape(input.pattern)) return { ok: false, message: "glob patterns must stay inside the job directory" };
    if (toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit" || toolName === "NotebookEdit") {
      const rel = relPath(workdir, pathsOf(toolName, input)[0] ?? "");
      if (!writeRoots.some((r) => rel.startsWith(r) || (r.endsWith("-") && rel.split("/").some((seg) => seg.startsWith(r))))) {
        return { ok: false, message: `writes are limited to ${writeRoots.join(", ")} (the gate's templates and the reviewed harness are read-only)` };
      }
    }
    return { ok: true };
  }
  if (toolName === "ToolSearch" || toolName === "TodoWrite" || toolName === "Skill") return { ok: true };
  return { ok: false, message: `${toolName} is not available in the factory sandbox` };
}

/** The tools a mode starts with (the SDK `tools` option); everything else is not even offered to the model. */
export function toolsFor(mode) {
  return mode === "audit" ? ["Read", "Glob", "Grep", "Bash", "Task", "Skill", "ToolSearch"] : ["Read", "Write", "Edit", "Glob", "Grep", "Bash"];
}

const KEEP_ENV = /^(PATH|Path|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SystemRoot|SYSTEMROOT|windir|TEMP|TMP|TMPDIR|LANG|LC_.*|TERM|COMSPEC|ComSpec|PATHEXT|OS|NUMBER_OF_PROCESSORS|PROCESSOR_.*|ProgramData|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|CommonProgramFiles|CommonProgramFiles\(x86\)|CommonProgramW6432|USERNAME|USER|LOGNAME|SHELL|CLAUDE_CODE_GIT_BASH_PATH)$/;

/**
 * The environment of the SDK subprocess: toolchain basics and the model key, nothing else. In particular none of the operator's keys
 * (HEDERA_*, *_PRIVATE_KEY, DATABASE_URL, ...) is ever passed.
 */
export function sandboxEnv(source, extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(source)) if (v !== undefined && KEEP_ENV.test(k)) out[k] = v;
  if (source.ANTHROPIC_API_KEY) out.ANTHROPIC_API_KEY = source.ANTHROPIC_API_KEY;
  return { ...out, ...extra };
}
