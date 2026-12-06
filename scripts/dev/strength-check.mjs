// Template strength check for the rule modules (PROPOSAL 6.20). Runs the Halmos rule properties against deliberately broken modules
// (contracts/test/halmos/broken) and fails unless EVERY broken module produces a counterexample, and the control (the same harness over
// a defect-free module) passes. A property suite that cannot fail proves nothing.
//
// Usage: node scripts/dev/strength-check.mjs [--only <ContractName>[,<ContractName>...]] [--list]
// Needs halmos and forge on PATH (scripts/dev/with-foundry.mjs adds the usual install directories). About 5-10 minutes in total.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const withFoundry = join(here, "with-foundry.mjs");
const contractsDir = resolve(here, "..", "..", "contracts");

/** Each variant, the defect it carries and what the run must show. */
export const VARIANTS = [
  { contract: "HalmosControlRule", expect: "pass", defect: "none (the real RuleModule)" },
  { contract: "HalmosControlReader", expect: "pass", defect: "none (the broken-module reader with every defect off)" },
  { contract: "HalmosBrokenAlwaysTriggered", expect: "fail", defect: "check() always reports triggered" },
  { contract: "HalmosBrokenFlippedComparison", expect: "fail", defect: "< and > swapped" },
  { contract: "HalmosBrokenIgnoresStaleness", expect: "fail", defect: "answers of any age are trusted" },
  { contract: "HalmosBrokenExitsImmediately", expect: "fail", defect: "poke() exits without consulting check()" },
  { contract: "HalmosBrokenAcceptsFuture", expect: "fail", defect: "updatedAt ahead of the block time is trusted" },
  { contract: "HalmosBrokenIgnoresRound", expect: "fail", defect: "answeredInRound < roundId is trusted" },
  { contract: "HalmosBrokenAcceptsZeroAnswer", expect: "fail", defect: "a zero answer is trusted" },
  { contract: "HalmosBrokenCallsOtherFunction", expect: "fail", defect: "poke() also calls vault.withdraw" },
  { contract: "HalmosBrokenExitsOtherTake", expect: "fail", defect: "poke() exits a different take" },
  { contract: "HalmosBrokenRearmsWhenTriggered", expect: "fail", defect: "poke() re-arms its HSS schedule after the exit it just made" },
  { contract: "HalmosBrokenRearmsWhenClosed", expect: "fail", defect: "the module keeps scheduling for a take that is not open" },
  { contract: "HalmosBrokenNeverRearms", expect: "fail", defect: "poke() never re-arms: the module goes silent after the first poke" },
  { contract: "HalmosBrokenSchedulesWrongTarget", expect: "fail", defect: "the booked schedule targets the vault instead of the module's own poke()" },
  { contract: "HalmosBrokenIgnoresInterval", expect: "fail", defect: "the module ignores its per-take check interval (always 15 minutes)" },
];

/**
 * Parses `halmos` console output into per-test verdicts. Output is whitespace-normalised first, so verdict lines that the
 * terminal width wrapped (long 8-argument signatures) still parse; a verdict is `[X] name(` anywhere in the text.
 */
export function parseHalmos(output) {
  const results = [];
  // halmos colours its verdicts even when piped; progress lines overwrite each other with \r
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "").replace(/\r(?!\n)/g, "\n").replace(/\s+/g, " ");
  const seen = new Set();
  for (const m of plain.matchAll(/\[(PASS|FAIL|TIMEOUT|ERROR|SKIP)\] (\w+) ?\(/g)) {
    const key = `${m[1]}:${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ verdict: m[1], test: m[2] });
  }
  return results;
}

/**
 * Decides whether a variant's run meets its expectation. Returns { ok, message }.
 * `expectedTests` (names of every checkBroken_ property) makes an incomplete control an error.
 */
export function judge(variant, results, exitCode, expectedTests) {
  const failed = results.filter((r) => r.verdict === "FAIL");
  const passed = results.filter((r) => r.verdict === "PASS");
  const inconclusive = results.filter((r) => r.verdict === "TIMEOUT" || r.verdict === "ERROR");
  if (variant.expect === "fail") {
    // only a reported FAIL (counterexample) is a catch: a nonzero exit alone can be a compile error, a crash or a timeout
    if (failed.length === 0) {
      if (inconclusive.length > 0) {
        return { ok: false, message: `check failure: ${inconclusive.map((r) => `${r.test} ${r.verdict}`).join(", ")} (exit ${exitCode}); a compile error or timeout is not a counterexample for "${variant.defect}"` };
      }
      if (exitCode !== 0) {
        return { ok: false, message: `check failure: halmos exited ${exitCode} without reporting a failed property (compile error or crash?); not counted as a catch for "${variant.defect}"` };
      }
      return { ok: false, message: `no counterexample found (${passed.length} passed, exit ${exitCode}): the properties do not catch "${variant.defect}"` };
    }
    return { ok: true, message: `caught by ${failed.map((r) => r.test).join(", ")}` };
  }
  if (failed.length > 0 || inconclusive.length > 0 || passed.length === 0 || exitCode !== 0) {
    return { ok: false, message: `control must pass every property: ${passed.length} passed, ${failed.length} failed (${failed.map((r) => r.test).join(", ")}), ${inconclusive.length} inconclusive, exit ${exitCode}` };
  }
  if (expectedTests) {
    const have = new Set(passed.map((r) => r.test));
    const missing = expectedTests.filter((t) => !have.has(t));
    if (missing.length > 0) {
      return { ok: false, message: `control reported ${passed.length} of ${expectedTests.length} properties (missing verdicts: ${missing.join(", ")})` };
    }
  }
  return { ok: true, message: `${passed.length} properties passed` };
}

/** Names of every checkBroken_ property the harness declares. */
export function expectedProperties() {
  const source = readFileSync(join(contractsDir, "test", "halmos", "RuleModule.halmos.t.sol"), "utf8");
  const start = source.indexOf("abstract contract RuleBrokenChecks");
  return [...source.slice(start).matchAll(/function (checkBroken_\w+)\(/g)].map((m) => m[1]);
}

function runHalmos(contract) {
  return new Promise((resolveRun) => {
    const args = [withFoundry, "--cwd", contractsDir, "halmos", "--contract", contract, "--function", "^checkBroken_", "--early-exit"];
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, COLUMNS: "1000" } });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", (err) => resolveRun({ output: `${output}\n${err.message}`, code: 127 }));
    child.on("exit", (code) => resolveRun({ output, code: code ?? 1 }));
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--list")) {
    for (const v of VARIANTS) console.log(`${v.contract.padEnd(34)} ${v.expect.padEnd(5)} ${v.defect}`);
    return 0;
  }
  const onlyAt = argv.indexOf("--only");
  const only = onlyAt >= 0 ? new Set((argv[onlyAt + 1] ?? "").split(",").filter(Boolean)) : undefined;
  const variants = only ? VARIANTS.filter((v) => only.has(v.contract)) : VARIANTS;
  if (only && variants.length === 0) {
    console.error(`strength-check: no variant matches ${[...only].join(",")}`);
    return 2;
  }

  const expected = expectedProperties();
  let bad = 0;
  for (const variant of variants) {
    const started = Date.now();
    const { output, code } = await runHalmos(variant.contract);
    const results = parseHalmos(output);
    if (results.length === 0) {
      bad++;
      console.log(`ERROR ${variant.contract}: halmos produced no results (exit ${code})\n${output.split(/\r?\n/).slice(-12).join("\n")}`);
      continue;
    }
    const verdict = judge(variant, results, code, variant.expect === "pass" ? expected : undefined);
    if (!verdict.ok) bad++;
    console.log(`${verdict.ok ? "OK   " : "FAIL "} ${variant.contract} [${variant.expect === "fail" ? "must fail" : "must pass"}, ${((Date.now() - started) / 1000).toFixed(0)}s] ${verdict.message}`);
  }
  console.log(bad === 0 ? `\nstrength check passed: ${variants.length} variants behaved as required` : `\nstrength check FAILED: ${bad} of ${variants.length} variants did not behave as required`);
  return bad === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main());
}
