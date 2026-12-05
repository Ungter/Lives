// Template strength check for the PER-TAKE templates (PROPOSAL 6.20, "Template strength check (CI)"): the generated properties
// (`checkBroken_*` of PerTakeBrokenChecks) are run against deliberately broken rule modules and must find a counterexample for EVERY one of
// them, while the defect-free control must pass all of them. A gate that cannot fail proves nothing. It extends S2's runner
// (scripts/dev/strength-check.mjs, the generic properties) to the properties filled from a take's kill conditions.
//
//   npm run factory -- strength [--only <Variant>[,<Variant>]] [--list]
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RuleTree } from "../rules/spec.js";
import { GENERATED_DIR, renderGate, type RenderedGate } from "./templates.js";
import { parseHalmos } from "./tools.js";
import type { ToolRunner } from "./types.js";
import { jobDirs, prepareProject } from "./workdir.js";

export interface StrengthVariant {
  /** Name of the generated harness contract. */
  contract: string;
  /** Solidity expression creating the module under test (`address(this)` is its factory). */
  create: string;
  expect: "pass" | "fail";
  defect: string;
}

const L = (defect: number | string): string => `new BrokenLeaves(address(this), ${defect})`;

export const PER_TAKE_VARIANTS: readonly StrengthVariant[] = [
  { contract: "PerTakeControlRule", create: "new RuleModule(address(this))", expect: "pass", defect: "none (the real RuleModule)" },
  { contract: "PerTakeControlLeaves", create: L(0), expect: "pass", defect: "none (the broken-leaf module with every defect off)" },
  { contract: "PerTakeBrokenAlwaysTriggered", create: "new BrokenAlwaysTriggered(address(this))", expect: "fail", defect: "check() always reports triggered (the rule always holds)" },
  { contract: "PerTakeBrokenFlippedComparison", create: "new BrokenFlippedComparison(address(this))", expect: "fail", defect: "< and > swapped" },
  { contract: "PerTakeBrokenIgnoresStaleness", create: "new BrokenIgnoresStaleness(address(this))", expect: "fail", defect: "answers of any age are trusted" },
  { contract: "PerTakeBrokenExitsImmediately", create: "new BrokenExitsImmediately(address(this))", expect: "fail", defect: "poke() exits without consulting check()" },
  { contract: "PerTakeBrokenAcceptsFuture", create: "new BrokenAcceptsFuture(address(this))", expect: "fail", defect: "updatedAt ahead of the block time is trusted" },
  { contract: "PerTakeBrokenIgnoresRound", create: "new BrokenIgnoresRound(address(this))", expect: "fail", defect: "answeredInRound < roundId is trusted" },
  { contract: "PerTakeBrokenAcceptsZeroAnswer", create: "new BrokenAcceptsZeroAnswer(address(this))", expect: "fail", defect: "a zero answer is trusted" },
  { contract: "PerTakeBrokenCallsOtherFunction", create: "new BrokenCallsOtherFunction(address(this))", expect: "fail", defect: "poke() also calls vault.withdraw" },
  { contract: "PerTakeBrokenExitsOtherTake", create: "new BrokenExitsOtherTake(address(this))", expect: "fail", defect: "poke() exits a different take" },
  { contract: "PerTakeBrokenTimeExclusive", create: L(1), expect: "fail", defect: "TimeAfter fires strictly after the deadline, not at it" },
  { contract: "PerTakeBrokenHealthInclusive", create: L(2), expect: "fail", defect: "HealthFactorBelow fires at a health factor equal to the level" },
  { contract: "PerTakeBrokenHealthIgnoresDebt", create: L(4), expect: "fail", defect: "HealthFactorBelow fires with no debt" },
  { contract: "PerTakeBrokenDrawdownStrict", create: L(8), expect: "fail", defect: "DrawdownBelow needs a loss strictly above bps" },
  { contract: "PerTakeBrokenDrawdownIgnoresStatus", create: L(16), expect: "fail", defect: "DrawdownBelow fires on a take that is not open" },
];

/** Which variants a tree's conditions can tell apart from the control (a defect in a primitive the take does not use cannot be caught). */
export function applicableVariants(gate: RenderedGate): StrengthVariant[] {
  const kinds = new Set(gate.leaves.map((l) => l.kind));
  const needs: Record<string, string> = {
    PerTakeBrokenFlippedComparison: "priceCross",
    PerTakeBrokenIgnoresStaleness: "priceCross",
    PerTakeBrokenAcceptsFuture: "priceCross",
    PerTakeBrokenIgnoresRound: "priceCross",
    PerTakeBrokenAcceptsZeroAnswer: "priceCross",
    PerTakeBrokenTimeExclusive: "timeAfter",
    PerTakeBrokenHealthInclusive: "healthFactorBelow",
    PerTakeBrokenHealthIgnoresDebt: "healthFactorBelow",
    PerTakeBrokenDrawdownStrict: "drawdownBelow",
    PerTakeBrokenDrawdownIgnoresStatus: "drawdownBelow",
  };
  return PER_TAKE_VARIANTS.filter((v) => !needs[v.contract] || kinds.has(needs[v.contract] as never));
}

/** The harness file: one contract per variant, each running the generated `checkBroken_*` properties against its module. */
export function renderStrengthHarness(variants: readonly StrengthVariant[], specHash: string): string {
  const lines = [
    "// SPDX-License-Identifier: MIT",
    `// GENERATED by src/factory/strength.ts (template strength check). spec ${specHash}`,
    "pragma solidity ^0.8.20;",
    "",
    'import {PerTakeBrokenChecks} from "./PerTake.halmos.t.sol";',
    'import {RuleModule} from "../../src/rules/RuleModule.sol";',
    'import {ControlReader, BrokenAlwaysTriggered, BrokenFlippedComparison, BrokenIgnoresStaleness, BrokenExitsImmediately, BrokenAcceptsFuture, BrokenIgnoresRound, BrokenAcceptsZeroAnswer, BrokenCallsOtherFunction, BrokenExitsOtherTake, BrokenLeaves} from "../halmos/broken/BrokenRules.sol";',
    "",
  ];
  for (const v of variants) {
    lines.push(`/// @dev ${v.expect === "pass" ? "control: must PASS" : "must FAIL"}: ${v.defect}`, `contract ${v.contract} is PerTakeBrokenChecks {`, "    function _newModule() internal override returns (RuleModule) {", `        return ${v.create};`, "    }", "}", "");
  }
  return lines.join("\n");
}

export interface StrengthOutcome {
  variant: string;
  expect: "pass" | "fail";
  ok: boolean;
  message: string;
  durationMs: number;
}

/** Same rule as scripts/dev/strength-check.mjs: a `fail` variant needs a counterexample, a `pass` variant every property. */
export function judgeVariant(variant: Pick<StrengthVariant, "expect" | "defect">, results: { test: string; verdict: string }[], exitCode: number, expectedTests?: readonly string[]): { ok: boolean; message: string } {
  const failed = results.filter((r) => r.verdict === "FAIL");
  const passed = results.filter((r) => r.verdict === "PASS");
  const inconclusive = results.filter((r) => r.verdict === "TIMEOUT" || r.verdict === "ERROR");
  if (variant.expect === "fail") {
    const caughtByExit = results.length > 0 && exitCode !== 0 && inconclusive.length === 0;
    if (failed.length === 0 && !caughtByExit) return { ok: false, message: `no counterexample found (${passed.length} passed, ${inconclusive.length} inconclusive, exit ${exitCode}): the properties do not catch "${variant.defect}"` };
    return { ok: true, message: failed.length > 0 ? `caught by ${failed.map((r) => r.test).join(", ")}` : `caught (halmos exit ${exitCode})` };
  }
  if (failed.length > 0 || inconclusive.length > 0 || passed.length === 0 || exitCode !== 0) {
    return { ok: false, message: `control must pass every property: ${passed.length} passed, ${failed.length} failed (${failed.map((r) => r.test).join(", ")}), ${inconclusive.length} inconclusive, exit ${exitCode}` };
  }
  if (expectedTests) {
    const have = new Set(passed.map((r) => r.test));
    const missing = expectedTests.filter((t) => !have.has(t));
    if (missing.length > 0) return { ok: false, message: `control reported ${passed.length} of ${expectedTests.length} properties (missing verdicts: ${missing.join(", ")})` };
  }
  return { ok: true, message: `${passed.length} properties passed` };
}

export interface StrengthOptions {
  repoRoot: string;
  tools: ToolRunner;
  tree: RuleTree;
  jobId?: string;
  only?: readonly string[];
  /** Variants to run (default: the ones that apply to the tree). */
  variants?: readonly StrengthVariant[];
  onResult?: (outcome: StrengthOutcome) => void;
  timeoutMs?: number;
}

export interface StrengthReport {
  ok: boolean;
  specHash: string;
  results: StrengthOutcome[];
  dir: string;
}

/** Builds the harness in a scratch project and runs `halmos --contract <variant> --function ^checkBroken_ --early-exit` for each variant. */
export async function runStrengthCheck(options: StrengthOptions): Promise<StrengthReport> {
  const gate = renderGate({ tree: options.tree });
  const jobId = options.jobId ?? `strength-${gate.specHash.slice(7, 15)}`;
  const all = options.variants ?? applicableVariants(gate);
  const variants = options.only ? all.filter((v) => options.only!.includes(v.contract)) : all;
  if (variants.length === 0) throw new Error("no strength variant matches");
  const harness = `${GENERATED_DIR}/PerTakeStrength.t.sol`;
  const generated = {
    [`${GENERATED_DIR}/PerTakeProps.sol`]: gate.props,
    [`${GENERATED_DIR}/PerTake.halmos.t.sol`]: gate.halmos,
    [harness]: renderStrengthHarness(variants, gate.specHash),
  };
  const dirs = prepareProject({ repoRoot: options.repoRoot, jobId, copy: "closure", entries: [harness, "src/rules/RuleModuleFactory.sol"], generated });
  mkdirSync(dirs.reports, { recursive: true });
  const expectedTests = gate.properties.map((p) => `checkBroken_${p.id}`);
  const results: StrengthOutcome[] = [];
  for (const variant of variants) {
    const started = Date.now();
    const run = await options.tools.halmos(["--contract", variant.contract, "--function", "^checkBroken_", ...(variant.expect === "fail" ? ["--early-exit"] : [])], dirs.project, { timeoutMs: options.timeoutMs });
    const parsed = parseHalmos(`${run.stdout}\n${run.stderr}`);
    const verdict = parsed.length === 0 ? { ok: false, message: `halmos produced no results (exit ${run.code}): ${run.stderr.split(/\r?\n/).slice(-3).join(" | ")}` } : judgeVariant(variant, parsed, run.code, variant.expect === "pass" ? expectedTests : undefined);
    const outcome: StrengthOutcome = { variant: variant.contract, expect: variant.expect, ok: verdict.ok, message: verdict.message, durationMs: Date.now() - started };
    results.push(outcome);
    options.onResult?.(outcome);
  }
  const report: StrengthReport = { ok: results.every((r) => r.ok), specHash: gate.specHash, results, dir: dirs.root };
  writeFileSync(join(dirs.reports, "strength.json"), `${JSON.stringify({ ...report, results: results.map(({ durationMs: _d, ...r }) => r) }, null, 2)}\n`);
  void dirname;
  return report;
}

export const strengthJobDir = (repoRoot: string, jobId: string): string => jobDirs(repoRoot, jobId).root;
