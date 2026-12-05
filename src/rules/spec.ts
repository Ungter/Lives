// Rule trees (PROPOSAL 6.8): the on-chain primitives a take's kill conditions compile to, and their flat `Node[]` encoding for
// contracts/src/rules/RuleModule.sol. Pure; nothing here touches a network.
import { getAddress, isAddress, zeroAddress, type Address } from "viem";

/** Enum order of `Kind` in RuleTypes.sol. */
export const RULE_KIND = { priceCross: 0, healthFactorBelow: 1, timeAfter: 2, drawdownBelow: 3, anyOf: 4, allOf: 5 } as const;
/** Enum order of `Op`. */
export const RULE_OP = { "<": 0, ">": 1 } as const;
/** `RuleReasons`: the reason a module passes to `vault.exit(takeId, reason)` (the vault's own codes 0..3 are manual, agent, owner, rule). */
export const RULE_REASON = { priceCross: 16, healthFactorBelow: 17, timeAfter: 18, drawdownBelow: 19, deleverage: 20 } as const;
export const MAX_RULE_NODES = 16;
export const MAX_ANSWER = 2n ** 120n;
const UINT64_MAX = 2n ** 64n - 1n;
const UINT128_MAX = 2n ** 128n - 1n;

/** The `Node` struct as viem encodes it. */
export interface RuleNode {
  kind: number;
  op: number;
  feedDecimals: number;
  secondaryDecimals: number;
  maxDeviationBps: number;
  maxStaleness: number;
  childMask: number;
  source: Address;
  secondary: Address;
  level: bigint;
}

export interface SecondaryFeed {
  feed: Address;
  decimals: number;
  /** |primary - secondary| as basis points of the primary, 1..10000. */
  maxDeviationBps: number;
}

export type PrimitiveSpec =
  | {
      kind: "priceCross";
      /** The pair the condition names (informational; the contract only sees the feed). */
      pair: string;
      /** Chainlink AggregatorV3 proxy. */
      feed: Address;
      op: "<" | ">";
      /** The level as the feed's raw integer answer (`feedDecimals` decimals). */
      level: bigint;
      feedDecimals: number;
      maxStalenessSec: number;
      secondary?: SecondaryFeed;
    }
  | {
      kind: "healthFactorBelow";
      market: string;
      /** Bonzo (Aave v2) LendingPool. The module reads `getUserAccountData(vault)`. */
      pool: Address;
      /** Health factor scaled 1e18. */
      levelWad: bigint;
    }
  | { kind: "timeAfter"; unix: number }
  | { kind: "drawdownBelow"; bps: number };

export type RuleTree = PrimitiveSpec | { kind: "anyOf" | "allOf"; children: RuleTree[] };

const leaf = (): RuleNode => ({
  kind: 0,
  op: 0,
  feedDecimals: 0,
  secondaryDecimals: 0,
  maxDeviationBps: 0,
  maxStaleness: 0,
  childMask: 0,
  source: zeroAddress,
  secondary: zeroAddress,
  level: 0n,
});

/** A primitive as one node. */
export function primitiveNode(spec: PrimitiveSpec): RuleNode {
  switch (spec.kind) {
    case "priceCross":
      return {
        ...leaf(),
        kind: RULE_KIND.priceCross,
        op: RULE_OP[spec.op],
        feedDecimals: spec.feedDecimals,
        secondaryDecimals: spec.secondary?.decimals ?? 0,
        maxDeviationBps: spec.secondary?.maxDeviationBps ?? 0,
        maxStaleness: spec.maxStalenessSec,
        source: getAddress(spec.feed),
        secondary: spec.secondary ? getAddress(spec.secondary.feed) : zeroAddress,
        level: spec.level,
      };
    case "healthFactorBelow":
      return { ...leaf(), kind: RULE_KIND.healthFactorBelow, source: getAddress(spec.pool), level: spec.levelWad };
    case "timeAfter":
      return { ...leaf(), kind: RULE_KIND.timeAfter, level: BigInt(spec.unix) };
    case "drawdownBelow":
      return { ...leaf(), kind: RULE_KIND.drawdownBelow, level: BigInt(spec.bps) };
  }
}

export class RuleTreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleTreeError";
  }
}

/** The tree for a take's on-chain kill conditions: any of them exits. One condition is its own root; none is an error. */
export function treeFor(onchain: readonly PrimitiveSpec[]): RuleTree {
  if (onchain.length === 0) throw new RuleTreeError("a rule module needs at least one on-chain condition");
  return onchain.length === 1 ? onchain[0]! : { kind: "anyOf", children: [...onchain] };
}

/**
 * Pre-order flattening: node 0 is the root, a combinator's children come after it and their indices are bits of its `childMask`
 * (what the contract requires: every node but the root has exactly one parent, with a lower index).
 */
export function buildNodes(tree: RuleTree): RuleNode[] {
  const nodes: RuleNode[] = [];
  const visit = (t: RuleTree): number => {
    const index = nodes.length;
    if (index >= MAX_RULE_NODES) throw new RuleTreeError(`a rule has at most ${MAX_RULE_NODES} nodes`);
    if (t.kind === "anyOf" || t.kind === "allOf") {
      if (t.children.length === 0) throw new RuleTreeError(`${t.kind} needs at least one child`);
      const node: RuleNode = { ...leaf(), kind: RULE_KIND[t.kind] };
      nodes.push(node);
      let mask = 0;
      for (const child of t.children) mask |= 1 << visit(child);
      node.childMask = mask;
    } else {
      nodes.push(primitiveNode(t as PrimitiveSpec));
    }
    return index;
  };
  visit(tree);
  return nodes;
}

/** Number of nodes `tree` flattens to. */
export function nodeCountOf(tree: RuleTree): number {
  return tree.kind === "anyOf" || tree.kind === "allOf" ? 1 + tree.children.reduce((n, c) => n + nodeCountOf(c), 0) : 1;
}

/** Mirrors the contract's initializer: the reasons `RuleModule.initialize` would revert with, in node order. Empty = accepted (feeds aside). */
export function validateNodes(nodes: readonly RuleNode[]): string[] {
  const errors: string[] = [];
  const n = nodes.length;
  if (n === 0 || n > MAX_RULE_NODES) return [`${n} nodes (need 1..${MAX_RULE_NODES})`];
  let parented = 0;
  nodes.forEach((node, i) => {
    const bad = (why: string) => errors.push(`node ${i}: ${why}`);
    const unusedFeedFields = node.secondary !== zeroAddress || node.maxStaleness !== 0 || node.maxDeviationBps !== 0 || node.feedDecimals !== 0 || node.secondaryDecimals !== 0 || node.op !== 0;
    if (node.kind === RULE_KIND.anyOf || node.kind === RULE_KIND.allOf) {
      const allowed = (2 ** n - 1) & ~(2 ** (i + 1) - 1);
      if (node.childMask === 0 || (node.childMask & ~allowed) !== 0) bad("children must be later nodes of this rule");
      if (node.source !== zeroAddress || node.level !== 0n || unusedFeedFields) bad("a combinator carries only a child mask");
      if ((parented & node.childMask) !== 0) bad("a child with two parents");
      parented |= node.childMask;
      return;
    }
    if (node.childMask !== 0) bad("a primitive has no children");
    switch (node.kind) {
      case RULE_KIND.priceCross:
        if (node.level === 0n || node.level > MAX_ANSWER) bad("level outside 1..2^120");
        if (node.maxStaleness === 0) bad("maxStaleness is zero");
        if (!isAddress(node.source) || node.source === zeroAddress) bad("no feed");
        if (node.feedDecimals > 18) bad("feed decimals above 18");
        if (node.secondary === zeroAddress) {
          if (node.secondaryDecimals !== 0 || node.maxDeviationBps !== 0) bad("deviation fields without a secondary feed");
        } else {
          if (node.maxDeviationBps < 1 || node.maxDeviationBps > 10_000) bad("deviation outside 1..10000 bps");
          if (node.secondaryDecimals > 18) bad("secondary decimals above 18");
        }
        break;
      case RULE_KIND.healthFactorBelow:
        if (node.source === zeroAddress || node.level === 0n || node.level > UINT128_MAX) bad("needs a pool and a level in 1..2^128");
        if (unusedFeedFields) bad("unused fields must be zero");
        break;
      case RULE_KIND.timeAfter:
        if (node.source !== zeroAddress || node.level === 0n || node.level > UINT64_MAX) bad("needs a unix time in 1..2^64");
        if (unusedFeedFields) bad("unused fields must be zero");
        break;
      case RULE_KIND.drawdownBelow:
        if (node.source !== zeroAddress || node.level === 0n || node.level > 10_000n) bad("needs bps in 1..10000");
        if (unusedFeedFields) bad("unused fields must be zero");
        break;
      default:
        bad(`unknown kind ${node.kind}`);
    }
  });
  if (errors.length === 0 && parented !== 2 ** n - 2) errors.push("a node has no parent (dead branch)");
  return errors;
}

/** Inverse of `buildNodes` (for reading a deployed module back). Throws RuleTreeError on an inconsistent node list. */
export function decodeNodes(nodes: readonly RuleNode[]): RuleTree {
  const problems = validateNodes(nodes);
  if (problems.length > 0) throw new RuleTreeError(`invalid rule nodes: ${problems.join("; ")}`);
  const build = (i: number): RuleTree => {
    const node = nodes[i]!;
    switch (node.kind) {
      case RULE_KIND.anyOf:
      case RULE_KIND.allOf: {
        const children: RuleTree[] = [];
        for (let j = i + 1; j < nodes.length; j++) if ((node.childMask >> j) & 1) children.push(build(j));
        return { kind: node.kind === RULE_KIND.anyOf ? "anyOf" : "allOf", children };
      }
      case RULE_KIND.priceCross:
        return {
          kind: "priceCross",
          pair: "",
          feed: node.source,
          op: node.op === RULE_OP[">"] ? ">" : "<",
          level: node.level,
          feedDecimals: node.feedDecimals,
          maxStalenessSec: node.maxStaleness,
          ...(node.secondary !== zeroAddress ? { secondary: { feed: node.secondary, decimals: node.secondaryDecimals, maxDeviationBps: node.maxDeviationBps } } : {}),
        };
      case RULE_KIND.healthFactorBelow:
        return { kind: "healthFactorBelow", market: "", pool: node.source, levelWad: node.level };
      case RULE_KIND.timeAfter:
        return { kind: "timeAfter", unix: Number(node.level) };
      default:
        return { kind: "drawdownBelow", bps: Number(node.level) };
    }
  };
  return build(0);
}

/** One line per primitive, for logs, the CLI and the approval screen. */
export function describeTree(tree: RuleTree): string {
  switch (tree.kind) {
    case "anyOf":
    case "allOf":
      return `${tree.kind}(${tree.children.map(describeTree).join(", ")})`;
    case "priceCross":
      return `price ${tree.pair || tree.feed} ${tree.op} ${tree.level}e-${tree.feedDecimals}${tree.secondary ? ` (secondary ${tree.secondary.feed} within ${tree.secondary.maxDeviationBps} bps)` : ""}, max age ${tree.maxStalenessSec}s`;
    case "healthFactorBelow":
      return `health factor on ${tree.market || tree.pool} < ${Number(tree.levelWad) / 1e18}`;
    case "timeAfter":
      return `time >= ${tree.unix}`;
    case "drawdownBelow":
      return `drawdown >= ${tree.bps} bps`;
  }
}
