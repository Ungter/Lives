// The FIXED, reviewed templates of the per-take deploy gate (PROPOSAL 6.8 "Per-take symbolic checks", 6.20). They turn a take's kill
// conditions (as rule primitives, src/rules/spec.ts) into
//   - Halmos `check_*` properties (contract `PerTakeHalmos`), the deploy gate,
//   - the same properties under `checkBroken_*` (abstract `PerTakeBrokenChecks`), run against deliberately broken modules by the template
//     strength check (strength.ts),
//   - Foundry unit + fuzz tests (contract `PerTakeTest`).
// The model NEVER writes or edits any of this: the only inputs are literals taken from the kill conditions (levels, feed decimals, ages,
// deadlines), rendered into fixed text. Everything shared lives in contracts/test/halmos/PerTakeBase.sol (reviewed once).
//
// What every filled template proves, for EVERY input the prover can choose (round data, answer, block time, pool data, vault values):
//   priceCross        fires when a fresh, complete, positive answer crosses the level; holds while it does not; never fires on a stale answer,
//                     a non-positive one, an incomplete round or an `updatedAt` ahead of `block.timestamp`; (secondary feed) fires only while the
//                     second feed is usable and within the deviation
//   healthFactorBelow fires iff the pool reports debt and a health factor strictly below the level; a pool that reverts or answers short never fires
//   timeAfter         fires iff `block.timestamp >= unix`
//   drawdownBelow     fires iff the take is open, both values are complete and the loss is at least `bps`; never when closed or incomplete
//   module            poke() with nothing fired calls nothing on the vault; poke() with a fired rule calls ONLY `vault.exit(take, reason)` (the S7
//                     variant: `vault.deleverage` for a fired health rule) for its own take, once, and moves no funds
import { z } from "zod";
import { hashJson } from "../lib/hash.js";
import { MAX_ANSWER, MAX_RULE_NODES, type PrimitiveSpec, type RuleTree } from "../rules/spec.js";
import { DEFAULT_CHECK_INTERVAL_SEC } from "../rules/cost.js";
import { CHECK_INTERVAL_MAX_SEC, CHECK_INTERVAL_MIN_SEC } from "../shared/schemas.js";

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

/** The block time of the concrete scenarios (PerTakeBase.START). A deadline before it is not a plausible `TimeAfter`. */
export const SCENARIO_START = 1_000_000n;
const MIN_DEADLINE = 2_000_000n;
export const MAX_GATE_LEAVES = MAX_RULE_NODES - 1;
/** Reasons: RuleReasons.PRICE .. DRAWDOWN. */
const UINT64 = 2n ** 64n;

export type GateLeaf =
  | { kind: "priceCross"; level: bigint; gt: boolean; decimals: number; stale: number; secondary?: { decimals: number; devBps: number } }
  | { kind: "healthFactorBelow"; levelWad: bigint }
  | { kind: "timeAfter"; unix: bigint }
  | { kind: "drawdownBelow"; bps: number };

export type GateVariant = "exit" | "deleverage";
export type GateMode = "composition" | "freeForm";

/** The leaves of a rule the gate can check: one primitive, or an `anyOf` of primitives (what `treeFor` produces). */
export function gateLeaves(tree: RuleTree): GateLeaf[] {
  const specs: PrimitiveSpec[] = [];
  const isCombinator = (t: RuleTree): t is Extract<RuleTree, { children: RuleTree[] }> => t.kind === "anyOf" || t.kind === "allOf";
  if (isCombinator(tree)) {
    if (tree.kind === "allOf") throw new TemplateError("the gate has no template for an allOf root (the planner only produces anyOf)");
    for (const child of tree.children) {
      if (isCombinator(child)) throw new TemplateError("the gate has no template for nested combinators");
      specs.push(child);
    }
  } else specs.push(tree);
  if (specs.length === 0 || specs.length > MAX_GATE_LEAVES) throw new TemplateError(`the gate takes 1..${MAX_GATE_LEAVES} conditions (got ${specs.length})`);
  return specs.map(leafOf);
}

function leafOf(spec: PrimitiveSpec): GateLeaf {
  switch (spec.kind) {
    case "priceCross": {
      const gt = spec.op === ">";
      if (!gt && spec.level < 2n) throw new TemplateError(`a price '<' ${spec.level} can never fire (the smallest positive answer is 1)`);
      if (gt && spec.level >= MAX_ANSWER) throw new TemplateError("a price '>' level at the trusted maximum can never fire");
      if (spec.level < 1n || spec.level > MAX_ANSWER) throw new TemplateError("price level outside 1..2^120");
      if (spec.secondary && spec.secondary.decimals < spec.feedDecimals) {
        throw new TemplateError("the second feed has fewer decimals than the primary: the gate's deviation reference needs the second to be at least as precise");
      }
      return {
        kind: "priceCross",
        level: spec.level,
        gt,
        decimals: spec.feedDecimals,
        stale: spec.maxStalenessSec,
        ...(spec.secondary ? { secondary: { decimals: spec.secondary.decimals, devBps: spec.secondary.maxDeviationBps } } : {}),
      };
    }
    case "healthFactorBelow":
      if (spec.levelWad < 1n) throw new TemplateError("health factor level is zero");
      return { kind: "healthFactorBelow", levelWad: spec.levelWad };
    case "timeAfter":
      if (BigInt(spec.unix) < MIN_DEADLINE) throw new TemplateError(`a TimeAfter deadline before ${MIN_DEADLINE} (unix) is not a real date`);
      return { kind: "timeAfter", unix: BigInt(spec.unix) };
    case "drawdownBelow":
      if (spec.bps < 1 || spec.bps > 10_000) throw new TemplateError("drawdown bps outside 1..10000");
      return { kind: "drawdownBelow", bps: spec.bps };
  }
}

/** The answer a priceCross leaf fires on (one step past the level). */
export const firingAnswer = (leaf: Extract<GateLeaf, { kind: "priceCross" }>): bigint => (leaf.gt ? leaf.level + 1n : leaf.level - 1n);

/** A property: `check_<id>` (Halmos), `checkBroken_<id>` (strength check). */
export interface GateProperty {
  id: string;
  /** Leaf index, or undefined for module-level properties. */
  leaf?: number;
  kind: GateLeaf["kind"] | "module";
  /** What it proves, one line. */
  what: string;
  params: string;
  args: string;
}

const PRICE_PARAMS = "uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs";
const PRICE_ARGS = "roundId, answer, updatedAt, answeredInRound, nowTs";

export interface RenderedGate {
  mode: GateMode;
  variant: GateVariant;
  leaves: GateLeaf[];
  properties: GateProperty[];
  /** `hashJson` of what the template was filled with: the same kill conditions always give the same text. */
  specHash: string;
  /** contracts/test/generated/PerTakeProps.sol: the literals and the property bodies. */
  props: string;
  /** contracts/test/generated/PerTake.halmos.t.sol: `PerTakeHalmos` (check_*) and `PerTakeBrokenChecks` (checkBroken_*). */
  halmos: string;
  /** contracts/test/generated/PerTake.t.sol: `PerTakeTest` (Foundry unit + fuzz). */
  foundry: string;
  /** Names of the Foundry tests. */
  tests: string[];
}

export const GENERATED_DIR = "test/generated";
export const FREE_FORM_CONTRACT = "GeneratedRule";
export const FREE_FORM_PATH = "src/generated/GeneratedRule.sol";

const lit = (n: bigint | number): string => n.toString();

/** Properties the template yields for `leaves` (also what the Halmos run must report, one verdict each). */
export function propertiesFor(leaves: readonly GateLeaf[]): GateProperty[] {
  const out: GateProperty[] = [];
  const add = (p: GateProperty): void => void out.push(p);
  leaves.forEach((leaf, i) => {
    const L = `L${i}`;
    switch (leaf.kind) {
      case "priceCross":
        add({ id: `${L}_price_firesOnFreshCross`, leaf: i, kind: leaf.kind, what: "fires when a fresh, complete, positive answer crosses the kill level", params: PRICE_PARAMS, args: PRICE_ARGS });
        add({ id: `${L}_price_holdsWhileThesisHolds`, leaf: i, kind: leaf.kind, what: "holds while a usable answer stays on the safe side of the level", params: PRICE_PARAMS, args: PRICE_ARGS });
        add({ id: `${L}_price_neverFiresOnStale`, leaf: i, kind: leaf.kind, what: "never fires on an answer older than maxStaleness", params: PRICE_PARAMS, args: PRICE_ARGS });
        add({ id: `${L}_price_neverFiresOnNonPositive`, leaf: i, kind: leaf.kind, what: "never fires on a zero or negative answer", params: PRICE_PARAMS, args: PRICE_ARGS });
        add({ id: `${L}_price_neverFiresOnIncompleteRound`, leaf: i, kind: leaf.kind, what: "never fires when answeredInRound < roundId", params: PRICE_PARAMS, args: PRICE_ARGS });
        add({ id: `${L}_price_neverFiresOnFutureUpdate`, leaf: i, kind: leaf.kind, what: "never fires when updatedAt is ahead of block.timestamp", params: PRICE_PARAMS, args: PRICE_ARGS });
        if (leaf.secondary) {
          add({
            id: `${L}_price_secondaryGate`,
            leaf: i,
            kind: leaf.kind,
            what: "with a fresh crossing primary, fires iff the second feed is usable and within the deviation",
            params: "uint80 sRound, int256 sAnswer, uint256 sUpdatedAt, uint80 sAnsweredInRound, uint256 nowTs",
            args: "sRound, sAnswer, sUpdatedAt, sAnsweredInRound, nowTs",
          });
        }
        break;
      case "healthFactorBelow":
        add({ id: `${L}_health_firesBelowLevel`, leaf: i, kind: leaf.kind, what: "fires when the pool reports debt and a health factor below the level", params: "uint256 collateral, uint256 debt, uint256 healthFactor, uint256 nowTs", args: "collateral, debt, healthFactor, nowTs" });
        add({ id: `${L}_health_holdsAtOrAboveLevel`, leaf: i, kind: leaf.kind, what: "holds at or above the level, and with no debt", params: "uint256 collateral, uint256 debt, uint256 healthFactor, uint256 nowTs", args: "collateral, debt, healthFactor, nowTs" });
        add({ id: `${L}_health_unusablePoolNeverFires`, leaf: i, kind: leaf.kind, what: "a pool that reverts or answers with too little data never fires", params: "uint256 nowTs", args: "nowTs" });
        break;
      case "timeAfter":
        add({ id: `${L}_time_firesAtOrAfterDeadline`, leaf: i, kind: leaf.kind, what: "fires at and after the deadline", params: "uint256 nowTs", args: "nowTs" });
        add({ id: `${L}_time_holdsBeforeDeadline`, leaf: i, kind: leaf.kind, what: "holds before the deadline", params: "uint256 nowTs", args: "nowTs" });
        break;
      case "drawdownBelow": {
        const params = "uint8 status, uint256 entry, bool entryComplete, uint256 current, bool currentComplete, uint256 nowTs";
        const args = "status, entry, entryComplete, current, currentComplete, nowTs";
        add({ id: `${L}_drawdown_firesAtLossBound`, leaf: i, kind: leaf.kind, what: "fires on an open take whose complete value lost at least bps", params, args });
        add({ id: `${L}_drawdown_holdsBelowLossBound`, leaf: i, kind: leaf.kind, what: "holds while the loss is below bps", params, args });
        add({ id: `${L}_drawdown_neverFiresClosedOrIncomplete`, leaf: i, kind: leaf.kind, what: "never fires on a closed take or an incomplete valuation", params, args });
        break;
      }
    }
  });
  add({ id: "module_poke_idleMakesNoVaultCall", kind: "module", what: "poke() with nothing fired calls nothing on the vault", params: "uint256 nowTs", args: "nowTs" });
  leaves.forEach((_leaf, i) => {
    add({ id: `module_poke_L${i}_callsOnlyExit`, leaf: i, kind: "module", what: "poke() with this condition fired calls only vault.exit (or deleverage) for its own take and moves no funds", params: "", args: "" });
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------------------------------------------

function constants(leaves: readonly GateLeaf[]): string[] {
  const out: string[] = [];
  leaves.forEach((leaf, i) => {
    const L = `L${i}`;
    switch (leaf.kind) {
      case "priceCross":
        out.push(`uint256 internal constant ${L}_LEVEL = ${lit(leaf.level)};`);
        out.push(`bool internal constant ${L}_GT = ${leaf.gt};`);
        out.push(`uint8 internal constant ${L}_DEC = ${leaf.decimals};`);
        out.push(`uint32 internal constant ${L}_STALE = ${leaf.stale};`);
        out.push(`uint256 internal constant ${L}_FIRE = ${lit(firingAnswer(leaf))};`);
        if (leaf.secondary) {
          out.push(`uint8 internal constant ${L}_SDEC = ${leaf.secondary.decimals};`);
          out.push(`uint16 internal constant ${L}_DEV = ${leaf.secondary.devBps};`);
          out.push(`uint256 internal constant ${L}_SCALE = ${lit(10n ** BigInt(leaf.secondary.decimals - leaf.decimals))};`);
        }
        break;
      case "healthFactorBelow":
        out.push(`uint256 internal constant ${L}_LEVEL = ${lit(leaf.levelWad)};`);
        break;
      case "timeAfter":
        out.push(`uint256 internal constant ${L}_UNIX = ${lit(leaf.unix)};`);
        break;
      case "drawdownBelow":
        out.push(`uint256 internal constant ${L}_BPS = ${lit(leaf.bps)};`);
        break;
    }
  });
  return out;
}

/** Statements that build the neutral fixture's address for leaf `i` (what the leaf reads, set so the leaf does NOT fire). */
function neutralLines(leaves: readonly GateLeaf[]): string[] {
  const out: string[] = [];
  leaves.forEach((leaf, i) => {
    const L = `L${i}`;
    switch (leaf.kind) {
      case "priceCross":
        out.push(`src[${i}] = address(new SymFeed(${L}_DEC, 1, int256(${L}_LEVEL), nowTs, 1));`);
        if (leaf.secondary) out.push(`sec[${i}] = address(new SymFeed(${L}_SDEC, 1, int256(${L}_LEVEL * ${L}_SCALE), nowTs, 1));`);
        break;
      case "healthFactorBelow":
        out.push(`src[${i}] = address(new SymMarket(1, 1, ${L}_LEVEL));`);
        break;
      default:
        break;
    }
  });
  return out;
}

function nodeLines(leaves: readonly GateLeaf[]): { lines: string[]; count: number } {
  const n = leaves.length;
  const offset = n > 1 ? 1 : 0;
  const lines: string[] = [];
  if (n > 1) {
    let mask = 0;
    for (let i = 0; i < n; i++) mask |= 1 << (i + 1);
    lines.push(`nodes[0] = _anyOf(${mask});`);
  }
  leaves.forEach((leaf, i) => {
    const L = `L${i}`;
    const at = i + offset;
    switch (leaf.kind) {
      case "priceCross":
        lines.push(
          leaf.secondary
            ? `nodes[${at}] = _price(src[${i}], ${L}_GT, ${L}_LEVEL, ${L}_DEC, ${L}_STALE, sec[${i}], ${L}_SDEC, ${L}_DEV);`
            : `nodes[${at}] = _price(src[${i}], ${L}_GT, ${L}_LEVEL, ${L}_DEC, ${L}_STALE, address(0), 0, 0);`,
        );
        break;
      case "healthFactorBelow":
        lines.push(`nodes[${at}] = _health(src[${i}], ${L}_LEVEL);`);
        break;
      case "timeAfter":
        lines.push(`nodes[${at}] = _time(${L}_UNIX);`);
        break;
      case "drawdownBelow":
        lines.push(`nodes[${at}] = _drawdown(${L}_BPS);`);
        break;
    }
  });
  return { lines, count: n + offset };
}

const crossExpr = (L: string, v = "uint256(answer)"): string => `(${L}_GT ? ${v} > ${L}_LEVEL : ${v} < ${L}_LEVEL)`;

/** The module of leaf `i` whose price data is the property's (and, when there is a second feed, agrees with it). */
function priceModuleFn(leaf: Extract<GateLeaf, { kind: "priceCross" }>, i: number): string[] {
  const L = `L${i}`;
  const lines = [
    `function _${L}_module(uint80 roundId, int256 answer, uint256 updatedAt, uint80 answeredInRound, uint256 nowTs) internal returns (IRuleModule m) {`,
    `    (address[] memory src, address[] memory sec) = _neutral(nowTs);`,
    `    src[${i}] = address(new SymFeed(${L}_DEC, roundId, answer, updatedAt, answeredInRound));`,
  ];
  if (leaf.secondary) {
    lines.push(`    // the second feed agrees exactly with the primary (same value, more or equal decimals), so only the primary decides`);
    lines.push(`    sec[${i}] = address(new SymFeed(${L}_SDEC, 1, answer > 0 && uint256(answer) <= MAX_ANSWER ? answer * int256(${L}_SCALE) : answer, nowTs, 1));`);
  }
  lines.push(`    m = _build(src, sec);`, `    vm.warp(nowTs);`, `}`);
  return lines;
}

function propBodies(leaves: readonly GateLeaf[], mode: GateMode): string[] {
  const out: string[] = [];
  const push = (...lines: string[]): void => void out.push(...lines.map((l) => (l === "" ? "" : `    ${l}`)));
  const timeBound = "vm.assume(nowTs > 0 && nowTs < 2 ** 64);";
  leaves.forEach((leaf, i) => {
    const L = `L${i}`;
    switch (leaf.kind) {
      case "priceCross": {
        push(...priceModuleFn(leaf, i), "");
        const usable = `_usable(roundId, answer, updatedAt, answeredInRound, nowTs, ${L}_STALE)`;
        push(
          `function _p_${L}_price_firesOnFreshCross(${PRICE_PARAMS}) internal {`,
          `    ${timeBound}`,
          `    _beforeDeadlines(nowTs);`,
          `    vm.assume(${usable});`,
          `    vm.assume(${crossExpr(L)});`,
          `    IRuleModule m = _${L}_module(${PRICE_ARGS});`,
          `    (bool t, uint8 r) = m.check();`,
          `    assert(t);`,
          `    assert(r == RuleReasons.PRICE);`,
          `}`,
          "",
          `function _p_${L}_price_holdsWhileThesisHolds(${PRICE_PARAMS}) internal {`,
          `    ${timeBound}`,
          `    _beforeDeadlines(nowTs);`,
          `    vm.assume(${usable});`,
          `    vm.assume(!${crossExpr(L)});`,
          `    IRuleModule m = _${L}_module(${PRICE_ARGS});`,
          `    (bool t, uint8 r) = m.check();`,
          `    assert(!t);`,
          `    assert(r == 0);`,
          `}`,
          "",
          `function _p_${L}_price_neverFiresOnStale(${PRICE_PARAMS}) internal {`,
          `    ${timeBound}`,
          `    _beforeDeadlines(nowTs);`,
          `    vm.assume(answer > 0 && uint256(answer) <= MAX_ANSWER && answeredInRound >= roundId);`,
          `    vm.assume(updatedAt > 0 && updatedAt <= nowTs && nowTs - updatedAt > ${L}_STALE);`,
          `    vm.assume(${crossExpr(L)});`,
          `    IRuleModule m = _${L}_module(${PRICE_ARGS});`,
          `    (bool t,) = m.check();`,
          `    assert(!t);`,
          `}`,
          "",
          `function _p_${L}_price_neverFiresOnNonPositive(${PRICE_PARAMS}) internal {`,
          `    ${timeBound}`,
          `    _beforeDeadlines(nowTs);`,
          `    vm.assume(answer <= 0);`,
          `    IRuleModule m = _${L}_module(${PRICE_ARGS});`,
          `    (bool t,) = m.check();`,
          `    assert(!t);`,
          `}`,
          "",
          `function _p_${L}_price_neverFiresOnIncompleteRound(${PRICE_PARAMS}) internal {`,
          `    ${timeBound}`,
          `    _beforeDeadlines(nowTs);`,
          `    vm.assume(answeredInRound < roundId && answer > 0 && uint256(answer) <= MAX_ANSWER);`,
          `    vm.assume(updatedAt > 0 && updatedAt <= nowTs && nowTs - updatedAt <= ${L}_STALE);`,
          `    vm.assume(${crossExpr(L)});`,
          `    IRuleModule m = _${L}_module(${PRICE_ARGS});`,
          `    (bool t,) = m.check();`,
          `    assert(!t);`,
          `}`,
          "",
          `function _p_${L}_price_neverFiresOnFutureUpdate(${PRICE_PARAMS}) internal {`,
          `    ${timeBound}`,
          `    _beforeDeadlines(nowTs);`,
          `    vm.assume(updatedAt > nowTs && answer > 0 && uint256(answer) <= MAX_ANSWER && answeredInRound >= roundId);`,
          `    vm.assume(${crossExpr(L)});`,
          `    IRuleModule m = _${L}_module(${PRICE_ARGS});`,
          `    (bool t,) = m.check();`,
          `    assert(!t);`,
          `}`,
          "",
        );
        if (leaf.secondary) {
          push(
            `function _p_${L}_price_secondaryGate(uint80 sRound, int256 sAnswer, uint256 sUpdatedAt, uint80 sAnsweredInRound, uint256 nowTs) internal {`,
            `    ${timeBound}`,
            `    _beforeDeadlines(nowTs);`,
            `    vm.assume(sAnswer < int256(uint256(2 ** 64)));`,
            `    (address[] memory src, address[] memory sec) = _neutral(nowTs);`,
            `    src[${i}] = address(new SymFeed(${L}_DEC, 3, int256(${L}_FIRE), nowTs, 3));`,
            `    sec[${i}] = address(new SymFeed(${L}_SDEC, sRound, sAnswer, sUpdatedAt, sAnsweredInRound));`,
            `    IRuleModule m = _build(src, sec);`,
            `    vm.warp(nowTs);`,
            `    bool expected;`,
            `    if (_usable(sRound, sAnswer, sUpdatedAt, sAnsweredInRound, nowTs, ${L}_STALE)) {`,
            `        uint256 p = ${L}_FIRE * ${L}_SCALE;`,
            `        uint256 s = uint256(sAnswer);`,
            `        uint256 diff = p > s ? p - s : s - p;`,
            `        expected = diff * 10_000 <= uint256(${L}_DEV) * p;`,
            `    }`,
            `    (bool t,) = m.check();`,
            `    assert(t == expected);`,
            `}`,
            "",
          );
        }
        break;
      }
      case "healthFactorBelow": {
        const params = "uint256 collateral, uint256 debt, uint256 healthFactor, uint256 nowTs";
        push(
          `function _${L}_module(uint256 collateral, uint256 debt, uint256 healthFactor, uint256 nowTs) internal returns (IRuleModule m) {`,
          `    (address[] memory src, address[] memory sec) = _neutral(nowTs);`,
          `    src[${i}] = address(new SymMarket(collateral, debt, healthFactor));`,
          `    m = _build(src, sec);`,
          `    vm.warp(nowTs);`,
          `}`,
          "",
          `function _p_${L}_health_firesBelowLevel(${params}) internal {`,
          `    ${timeBound}`,
          `    _beforeDeadlines(nowTs);`,
          `    vm.assume(debt > 0 && healthFactor < ${L}_LEVEL);`,
          `    IRuleModule m = _${L}_module(collateral, debt, healthFactor, nowTs);`,
          `    (bool t, uint8 r) = m.check();`,
          `    assert(t);`,
          `    assert(r == RuleReasons.HEALTH);`,
          `}`,
          "",
          `function _p_${L}_health_holdsAtOrAboveLevel(${params}) internal {`,
          `    ${timeBound}`,
          `    _beforeDeadlines(nowTs);`,
          `    vm.assume(debt == 0 || healthFactor >= ${L}_LEVEL);`,
          `    IRuleModule m = _${L}_module(collateral, debt, healthFactor, nowTs);`,
          `    (bool t, uint8 r) = m.check();`,
          `    assert(!t);`,
          `    assert(r == 0);`,
          `}`,
          "",
          `function _p_${L}_health_unusablePoolNeverFires(uint256 nowTs) internal {`,
          `    ${timeBound}`,
          `    _beforeDeadlines(nowTs);`,
          `    (address[] memory src, address[] memory sec) = _neutral(nowTs);`,
          `    src[${i}] = address(new RevertingMarket());`,
          `    IRuleModule reverting = _build(src, sec);`,
          `    src[${i}] = address(new ShortMarket());`,
          `    IRuleModule shortAnswer = _build(src, sec);`,
          `    vm.warp(nowTs);`,
          `    (bool t1,) = reverting.check();`,
          `    (bool t2,) = shortAnswer.check();`,
          `    assert(!t1 && !t2);`,
          `}`,
          "",
        );
        break;
      }
      case "timeAfter":
        push(
          `function _p_${L}_time_firesAtOrAfterDeadline(uint256 nowTs) internal {`,
          `    vm.assume(nowTs >= ${L}_UNIX && nowTs < 2 ** 64);`,
          `    (address[] memory src, address[] memory sec) = _neutral(nowTs);`,
          `    IRuleModule m = _build(src, sec);`,
          `    vm.warp(nowTs);`,
          `    (bool t, uint8 r) = m.check();`,
          `    assert(t);`,
          `    assert(r != 0);`,
          `}`,
          "",
          `function _p_${L}_time_holdsBeforeDeadline(uint256 nowTs) internal {`,
          `    ${timeBound}`,
          `    vm.assume(nowTs < ${L}_UNIX);`,
          `    _beforeDeadlines(nowTs);`,
          `    (address[] memory src, address[] memory sec) = _neutral(nowTs);`,
          `    IRuleModule m = _build(src, sec);`,
          `    vm.warp(nowTs);`,
          `    (bool t, uint8 r) = m.check();`,
          `    assert(!t);`,
          `    assert(r == 0);`,
          `}`,
          "",
        );
        break;
      case "drawdownBelow": {
        const params = "uint8 status, uint256 entry, bool entryComplete, uint256 current, bool currentComplete, uint256 nowTs";
        const setup = [
          `    ${timeBound}`,
          `    _beforeDeadlines(nowTs);`,
          `    (address[] memory src, address[] memory sec) = _neutral(nowTs);`,
          `    spy.setNav(status, entry, entryComplete, current, currentComplete);`,
          `    IRuleModule m = _build(src, sec);`,
          `    vm.warp(nowTs);`,
          `    (bool t, uint8 r) = m.check();`,
        ];
        const lost = `current < entry && (entry - current) * 10_000 >= ${L}_BPS * entry`;
        const valued = "status == 1 && entryComplete && currentComplete && entry != 0 && entry <= 2 ** 192";
        push(
          `function _p_${L}_drawdown_firesAtLossBound(${params}) internal {`,
          `    vm.assume(${valued} && ${lost});`,
          ...setup,
          `    assert(t);`,
          `    assert(r == RuleReasons.DRAWDOWN);`,
          `}`,
          "",
          `function _p_${L}_drawdown_holdsBelowLossBound(${params}) internal {`,
          `    vm.assume(${valued} && !(${lost}));`,
          ...setup,
          `    assert(!t);`,
          `    assert(r == 0);`,
          `}`,
          "",
          `function _p_${L}_drawdown_neverFiresClosedOrIncomplete(${params}) internal {`,
          `    vm.assume(status != 1 || !entryComplete || !currentComplete || entry == 0 || entry > 2 ** 192);`,
          ...setup,
          `    assert(!t);`,
          `}`,
          "",
        );
        break;
      }
    }
  });

  // module level
  push(
    `function _p_module_poke_idleMakesNoVaultCall(uint256 nowTs) internal {`,
    `    ${timeBound}`,
    `    _beforeDeadlines(nowTs);`,
    `    (address[] memory src, address[] memory sec) = _neutral(nowTs);`,
    `    IRuleModule m = _build(src, sec);`,
    `    vm.warp(nowTs);`,
    `    _pokeAndAssert(m, DELEVERAGE_VARIANT);`,
    // a composition with every condition neutral must not exit; a free-form module may have triggers the harness cannot neutralise
    ...(mode === "composition" ? [`    assert(spy.exitCalls() == 0 && spy.deleverageCalls() == 0);`] : []),
    `}`,
    "",
  );
  leaves.forEach((leaf, i) => {
    const L = `L${i}`;
    const fire: string[] = [];
    let now = "START";
    switch (leaf.kind) {
      case "priceCross":
        fire.push(`src[${i}] = address(new SymFeed(${L}_DEC, 1, int256(${L}_FIRE), nowTs, 1));`);
        if (leaf.secondary) fire.push(`sec[${i}] = address(new SymFeed(${L}_SDEC, 1, int256(${L}_FIRE * ${L}_SCALE), nowTs, 1));`);
        break;
      case "healthFactorBelow":
        fire.push(`src[${i}] = address(new SymMarket(0, 1, ${L}_LEVEL - 1));`);
        break;
      case "timeAfter":
        now = `START > ${L}_UNIX ? START : ${L}_UNIX`;
        break;
      case "drawdownBelow":
        fire.push(`spy.setNav(1, 10_000, true, 10_000 - ${L}_BPS, true);`);
        break;
    }
    push(
      `function _p_module_poke_${L}_callsOnlyExit() internal {`,
      `    uint256 nowTs = ${now};`,
      `    (address[] memory src, address[] memory sec) = _neutral(nowTs);`,
      ...fire.map((f) => `    ${f}`),
      `    IRuleModule m = _build(src, sec);`,
      `    vm.warp(nowTs);`,
      `    (bool t,) = m.check();`,
      `    assert(t);`,
      `    _pokeAndAssert(m, DELEVERAGE_VARIANT);`,
      `    assert(spy.exitCalls() + spy.deleverageCalls() == 1);`,
      `}`,
      "",
    );
  });
  return out;
}

const HEADER = (specHash: string, what: string): string[] => [
  `// SPDX-License-Identifier: MIT`,
  `// GENERATED by src/factory/templates.ts from a fixed, reviewed template (${what}). Do not edit: the model never writes these properties.`,
  `// spec ${specHash}`,
  `pragma solidity ^0.8.20;`,
  ``,
];

function renderProps(leaves: readonly GateLeaf[], mode: GateMode, variant: GateVariant, specHash: string, checkIntervalSec: number): string {
  const { lines: nodes, count } = nodeLines(leaves);
  const timeLeaves = leaves.flatMap((l, i) => (l.kind === "timeAfter" ? [i] : []));
  const priceIdx = leaves.flatMap((l, i) => (l.kind === "priceCross" ? [i] : []));
  const healthIdx = leaves.findIndex((l) => l.kind === "healthFactorBelow");
  const lines: string[] = [
    ...HEADER(specHash, "properties"),
    `import {PerTakeBase} from "../halmos/PerTakeBase.sol";`,
    `import {IRuleModule} from "../../src/interfaces/IRuleModule.sol";`,
    `import {Node, RuleReasons} from "../../src/rules/RuleTypes.sol";`,
    `import {SymFeed} from "../halmos/TakeVaultHalmosMocks.sol";`,
    `import {RevertingMarket, ShortMarket, SymMarket} from "../halmos/RuleHalmosMocks.sol";`,
    mode === "composition" ? `import {RuleModule} from "../../src/rules/RuleModule.sol";` : `import {${FREE_FORM_CONTRACT}} from "../../${FREE_FORM_PATH}";`,
    ``,
    `abstract contract PerTakeProps is PerTakeBase {`,
    `    bool internal constant DELEVERAGE_VARIANT = ${variant === "deleverage"};`,
    `    /// @dev The take's check interval (seconds between the module's scheduled self-checks): part of the module's identity.`,
    `    uint32 internal constant CHECK_INTERVAL = ${checkIntervalSec};`,
    ...constants(leaves).map((c) => `    ${c}`),
    ``,
  ];
  if (mode === "composition") lines.push(`    /// @dev The module under test: the real RuleModule (or a deliberately broken variant of it in the strength check).`, `    function _newModule() internal virtual returns (RuleModule);`, ``);
  lines.push(
    `    function _beforeDeadlines(uint256 nowTs) internal pure {`,
    ...(timeLeaves.length > 0 ? timeLeaves.map((i) => `        vm.assume(nowTs < L${i}_UNIX);`) : [`        nowTs;`]),
    `    }`,
    ``,
    `    /// @dev Every condition set so it does NOT fire at \`nowTs\`: a fresh answer exactly at its level, a pool at exactly its level, an open take with no loss.`,
    `    function _neutral(uint256 nowTs) internal returns (address[] memory src, address[] memory sec) {`,
    `        src = new address[](${leaves.length});`,
    `        sec = new address[](${leaves.length});`,
    ...neutralLines(leaves).map((l) => `        ${l}`),
    `        spy.setNav(1, 1_000_000, true, 1_000_000, true);`,
    `    }`,
    ``,
    `    function _build(address[] memory src, address[] memory sec) internal returns (IRuleModule) {`,
  );
  if (mode === "composition") {
    lines.push(`        Node[] memory nodes = new Node[](${count});`, ...nodes.map((l) => `        ${l}`), `        RuleModule m = _newModule();`, `        m.initialize(address(spy), TAKE, nodes, CHECK_INTERVAL);`, `        return IRuleModule(address(m));`);
  } else {
    lines.push(`        sec;`, `        address[] memory feeds = new address[](${priceIdx.length});`, ...priceIdx.map((p, k) => `        feeds[${k}] = src[${p}];`), `        return IRuleModule(address(new ${FREE_FORM_CONTRACT}(address(spy), TAKE, feeds, ${healthIdx >= 0 ? `src[${healthIdx}]` : "address(0)"})));`);
  }
  lines.push(`    }`, ``, ...propBodies(leaves, mode), `}`, ``);
  return lines.join("\n");
}

function wrappers(properties: readonly GateProperty[], prefix: "check_" | "checkBroken_"): string[] {
  return properties.flatMap((p) => [`    function ${prefix}${p.id}(${p.params}) public {`, `        _p_${p.id}(${p.args});`, `    }`, ``]);
}

function renderHalmos(leaves: readonly GateLeaf[], properties: readonly GateProperty[], mode: GateMode, variant: GateVariant, specHash: string): string {
  const moduleName = variant === "deleverage" ? "DeleverageRuleModule" : "RuleModule";
  const lines = [
    ...HEADER(specHash, "Halmos gate"),
    `import {PerTakeProps} from "./PerTakeProps.sol";`,
  ];
  if (mode === "composition") lines.push(`import {RuleModule} from "../../src/rules/RuleModule.sol";`, ...(variant === "deleverage" ? [`import {DeleverageRuleModule} from "../../src/rules/DeleverageRuleModule.sol";`] : []));
  lines.push(
    ``,
    `/// @notice The deploy gate: every property must PASS for the module to ship. Run: halmos --contract PerTakeHalmos`,
    `contract PerTakeHalmos is PerTakeProps {`,
  );
  if (mode === "composition") lines.push(`    function _newModule() internal override returns (RuleModule) {`, `        return new ${moduleName}(address(this));`, `    }`, ``);
  lines.push(...wrappers(properties, "check_"), `}`, ``);
  lines.push(
    `/// @notice The same properties as \`checkBroken_*\`: the template strength check runs them against modules with one defect each.`,
    `abstract contract PerTakeBrokenChecks is PerTakeProps {`,
    ...wrappers(properties, "checkBroken_"),
    `}`,
    ``,
  );
  void leaves;
  return lines.join("\n");
}

function renderFoundry(leaves: readonly GateLeaf[], mode: GateMode, variant: GateVariant, specHash: string): { source: string; tests: string[] } {
  const moduleName = variant === "deleverage" ? "DeleverageRuleModule" : "RuleModule";
  const tests: string[] = [];
  const body: string[] = [];
  const test = (name: string, params: string, ...lines: string[]): void => {
    tests.push(name);
    body.push(`    function ${name}(${params}) public {`, ...lines.map((l) => `        ${l}`), `    }`, ``);
  };
  leaves.forEach((leaf, i) => {
    const L = `L${i}`;
    switch (leaf.kind) {
      case "priceCross": {
        // the far side of the level, when it is a usable answer (1..2^120)
        const safeSide = leaf.gt ? leaf.level - 1n : leaf.level + 1n;
        test(
          `test_${L}_price_unit`,
          "",
          `// firing and holding answers, fresh and complete`,
          `_p_${L}_price_firesOnFreshCross(7, int256(${L}_FIRE), START, 7, START);`,
          `_p_${L}_price_holdsWhileThesisHolds(7, int256(${L}_LEVEL), START, 7, START);`,
          ...(safeSide >= 1n && safeSide <= MAX_ANSWER ? [`_p_${L}_price_holdsWhileThesisHolds(7, int256(${lit(safeSide)}), START, 7, START);`] : []),
          `// exactly maxStaleness old is fresh`,
          `if (START > uint256(${L}_STALE)) _p_${L}_price_firesOnFreshCross(7, int256(${L}_FIRE), START - ${L}_STALE, 7, START);`,
          `// one second older is stale`,
          `if (START > uint256(${L}_STALE) + 1) _p_${L}_price_neverFiresOnStale(7, int256(${L}_FIRE), START - ${L}_STALE - 1, 7, START);`,
          `// zero, negative, incomplete, from the future`,
          `_p_${L}_price_neverFiresOnNonPositive(7, 0, START, 7, START);`,
          `_p_${L}_price_neverFiresOnNonPositive(7, -1, START, 7, START);`,
          `_p_${L}_price_neverFiresOnIncompleteRound(8, int256(${L}_FIRE), START, 7, START);`,
          `_p_${L}_price_neverFiresOnFutureUpdate(7, int256(${L}_FIRE), START + 1, 7, START);`,
        );
        test(
          `testFuzz_${L}_price_exact`,
          "uint256 answerSeed, uint256 ageSeed, uint80 roundId, uint80 answeredInRound, bool negative",
          `uint256 mag = _bound(answerSeed, 0, ${L}_LEVEL * 2 + 2);`,
          `int256 answer = negative ? -int256(mag) : int256(mag);`,
          `uint256 age = _bound(ageSeed, 0, START - 1 < uint256(${L}_STALE) * 2 + 2 ? START - 1 : uint256(${L}_STALE) * 2 + 2);`,
          `uint256 updatedAt = START - age;`,
          `IRuleModule m = _${L}_module(roundId, answer, updatedAt, answeredInRound, START);`,
          `(bool t, uint8 r) = m.check();`,
          `bool expected = _usable(roundId, answer, updatedAt, answeredInRound, START, ${L}_STALE) && ${crossExpr(L)};`,
          `assertEq_(t, expected);`,
          `assert(r == (expected ? RuleReasons.PRICE : 0));`,
        );
        break;
      }
      case "healthFactorBelow":
        test(
          `test_${L}_health_unit`,
          "",
          `_p_${L}_health_firesBelowLevel(10, 1, ${L}_LEVEL - 1, START);`,
          `_p_${L}_health_holdsAtOrAboveLevel(10, 1, ${L}_LEVEL, START);`,
          `_p_${L}_health_holdsAtOrAboveLevel(10, 0, 0, START);`,
          `_p_${L}_health_unusablePoolNeverFires(START);`,
        );
        test(
          `testFuzz_${L}_health_exact`,
          "uint256 hfSeed, uint256 debtSeed",
          `uint256 hf = _bound(hfSeed, 0, ${L}_LEVEL * 2);`,
          `uint256 debt = _bound(debtSeed, 0, 3);`,
          `IRuleModule m = _${L}_module(5, debt, hf, START);`,
          `(bool t,) = m.check();`,
          `assertEq_(t, debt > 0 && hf < ${L}_LEVEL);`,
        );
        break;
      case "timeAfter":
        test(
          `test_${L}_time_unit`,
          "",
          `_p_${L}_time_firesAtOrAfterDeadline(${L}_UNIX);`,
          `_p_${L}_time_firesAtOrAfterDeadline(${L}_UNIX + 1);`,
          `_p_${L}_time_holdsBeforeDeadline(${L}_UNIX - 1);`,
          `_p_${L}_time_holdsBeforeDeadline(START);`,
        );
        break;
      case "drawdownBelow":
        test(
          `test_${L}_drawdown_unit`,
          "",
          `_p_${L}_drawdown_firesAtLossBound(1, 10_000, true, 10_000 - ${L}_BPS, true, START);`,
          `if (${L}_BPS > 1) _p_${L}_drawdown_holdsBelowLossBound(1, 10_000, true, 10_000 - ${L}_BPS + 1, true, START);`,
          `_p_${L}_drawdown_holdsBelowLossBound(1, 10_000, true, 10_000, true, START);`,
          `_p_${L}_drawdown_neverFiresClosedOrIncomplete(2, 10_000, true, 0, true, START);`,
          `_p_${L}_drawdown_neverFiresClosedOrIncomplete(1, 10_000, false, 0, true, START);`,
          `_p_${L}_drawdown_neverFiresClosedOrIncomplete(1, 10_000, true, 0, false, START);`,
        );
        test(
          `testFuzz_${L}_drawdown_exact`,
          "uint256 entrySeed, uint256 currentSeed",
          `uint256 entry = _bound(entrySeed, 1, 2 ** 100);`,
          `uint256 current = _bound(currentSeed, 0, entry * 2);`,
          `(address[] memory src, address[] memory sec) = _neutral(START);`,
          `spy.setNav(1, entry, true, current, true);`,
          `IRuleModule m = _build(src, sec);`,
          `vm.warp(START);`,
          `(bool t,) = m.check();`,
          `assertEq_(t, current < entry && (entry - current) * 10_000 >= ${L}_BPS * entry);`,
        );
        break;
    }
  });
  test("test_module_poke_idle", "", `_p_module_poke_idleMakesNoVaultCall(START);`);
  leaves.forEach((_leaf, i) => test(`test_module_poke_L${i}_callsOnlyExit`, "", `_p_module_poke_L${i}_callsOnlyExit();`));
  if (mode === "composition") {
    test(
      "test_module_checkInterval_isTheTakes",
      "",
      `(address[] memory src, address[] memory sec) = _neutral(START);`,
      `RuleModule m = RuleModule(payable(address(_build(src, sec))));`,
      `assertEq_(m.pokeInterval() == CHECK_INTERVAL, true);`,
    );
  }

  const source = [
    ...HEADER(specHash, "Foundry unit and fuzz tests"),
    `import {PerTakeProps} from "./PerTakeProps.sol";`,
    `import {IRuleModule} from "../../src/interfaces/IRuleModule.sol";`,
    `import {RuleReasons} from "../../src/rules/RuleTypes.sol";`,
    ...(mode === "composition" ? [`import {RuleModule} from "../../src/rules/RuleModule.sol";`, ...(variant === "deleverage" ? [`import {DeleverageRuleModule} from "../../src/rules/DeleverageRuleModule.sol";`] : [])] : []),
    ``,
    `/// @notice Unit and fuzz tests of the take's rule module, generated from the kill conditions (forge test --match-contract PerTakeTest).`,
    `contract PerTakeTest is PerTakeProps {`,
    ...(mode === "composition" ? [`    function _newModule() internal override returns (RuleModule) {`, `        return new ${moduleName}(address(this));`, `    }`, ``] : []),
    `    function assertEq_(bool a, bool b) internal pure {`,
    `        require(a == b, "property violated");`,
    `    }`,
    ``,
    ...body,
    `}`,
    ``,
  ].join("\n");
  return { source, tests };
}

export interface RenderInput {
  /** The take's on-chain rule. Only a free-form module may be gated without one (the structural properties alone). */
  tree?: RuleTree;
  mode?: GateMode;
  variant?: GateVariant;
  /** The take's check interval (the module's `pokeInterval`, CHECK_INTERVAL_MIN_SEC..CHECK_INTERVAL_MAX_SEC). Default 3600. */
  checkIntervalSec?: number;
}

const bigintToString = (_k: string, v: unknown): unknown => (typeof v === "bigint" ? v.toString() : v);

/** Fills the fixed templates from a rule tree. Throws TemplateError for a rule the gate has no template for (the take then stays off-chain). */
export function renderGate(input: RenderInput): RenderedGate {
  const mode = input.mode ?? "composition";
  const variant = input.variant ?? "exit";
  if (!input.tree && mode === "composition") throw new TemplateError("a composition needs a rule tree");
  const leaves = input.tree ? gateLeaves(input.tree) : [];
  if (variant === "deleverage" && !leaves.some((l) => l.kind === "healthFactorBelow")) throw new TemplateError("a deleverage module needs a healthFactorBelow condition");
  const checkIntervalSec = input.checkIntervalSec ?? DEFAULT_CHECK_INTERVAL_SEC;
  if (!Number.isInteger(checkIntervalSec) || checkIntervalSec < CHECK_INTERVAL_MIN_SEC || checkIntervalSec > CHECK_INTERVAL_MAX_SEC) {
    throw new TemplateError(`check interval ${checkIntervalSec}s outside ${CHECK_INTERVAL_MIN_SEC}..${CHECK_INTERVAL_MAX_SEC} s`);
  }
  const specHash = hashJson(JSON.parse(JSON.stringify({ leaves, mode, variant, ...(mode === "composition" ? { checkIntervalSec } : {}) }, bigintToString)));
  const properties = propertiesFor(leaves);
  const props = renderProps(leaves, mode, variant, specHash, checkIntervalSec);
  const halmos = renderHalmos(leaves, properties, mode, variant, specHash);
  const { source: foundry, tests } = renderFoundry(leaves, mode, variant, specHash);
  return { mode, variant, leaves, properties, specHash, props, halmos, foundry, tests };
}

/** A zod view of the gate's leaves (reports and tests). */
export const GateLeafSchema = z.object({ kind: z.string() }).passthrough();
void UINT64;
