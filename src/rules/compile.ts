// Kill conditions -> on-chain rule primitives (PROPOSAL 6.8). A condition becomes a primitive of the take's rule module only when the chain
// can decide it by itself with data it can trust; everything else stays with the off-chain watcher:
//  - evidence (conviction) conditions: they depend on the evidence graph, which lives in the database;
//  - priceCross without a Chainlink AggregatorV3 proxy for the pair on this network (Pyth ticks are off-chain; derived pairs such as
//    HBARX/USD multiply two feeds and have no single proxy), or whose feed decimals are unknown, or whose level does not fit the feed;
//  - healthFactorBelow without a Bonzo pool on this network (mainnet Bonzo is paused);
//  - drawdownBelow when the vault could not price its holdings at openTake (`drawdownOnchain: false`): the contract would fail closed;
//  - anything beyond the module's node limit.
import { getAddress, parseUnits, type Address } from "viem";
import type { KillCondition, Network } from "../shared/schemas.js";
import { CHAINLINK_FEEDS } from "../watcher/chainlink.js";
import { PAIR_ALIASES } from "../watcher/feeds.js";
import { MAX_ANSWER, MAX_RULE_NODES, type PrimitiveSpec, type SecondaryFeed } from "./spec.js";

/** Chainlink's heartbeat on Hedera is 24 h; with the 30 min grace the off-chain price source uses, the same bound the contract enforces. */
export const DEFAULT_MAX_STALENESS_SEC = 86_400 + 1_800;

export interface CompileContext {
  network: Network;
  /** pair -> feed proxy. Default: the Chainlink reference feeds for the network (src/watcher/chainlink.ts). */
  feeds?: Readonly<Record<string, { address: string }>>;
  /** Decimals of a feed proxy. Default: 8 for `.../USD` Chainlink feeds, unknown (so off-chain) for the rest; the installer reads `decimals()`. */
  feedDecimals?: (feed: Address, pair: string) => number | undefined;
  /** Seconds an answer may be old. Default 88 200 (heartbeat plus grace). */
  maxStalenessSec?: number;
  /**
   * An independent second AggregatorV3-compatible feed for a pair, with its decimals and the allowed disagreement. Supra is UNVERIFIED on
   * Hedera (src/config/networks.ts), so nothing is configured by default: the primary Chainlink feed alone decides.
   */
  secondary?: (pair: string) => SecondaryFeed | undefined;
  /** Bonzo (Aave v2) LendingPool a healthFactorBelow market reads, when the network has one. */
  bonzoPool?: Address | string;
  /** Whether DrawdownBelow can work: the vault valued its holdings at openTake. Default true. */
  drawdownOnchain?: boolean;
  /** Most primitives one module takes (the rule root counts as a node when there are several). Default: the contract's limit. */
  maxPrimitives?: number;
}

export type Enforcement = "onchain" | "offchain";

export interface Placement {
  condition: KillCondition;
  enforcement: Enforcement;
  /** The primitive, when on-chain. */
  spec?: PrimitiveSpec;
  /** Why it stays off-chain. */
  reason?: string;
}

export interface CompiledKillConditions {
  onchain: PrimitiveSpec[];
  offchain: KillCondition[];
  /** One entry per input condition, in input order (to update `kill_conditions` rows). */
  placements: Placement[];
}

/** The most primitives under one root: the root combinator takes a node of the 16. A lone primitive is its own root. */
export const MAX_PRIMITIVES = MAX_RULE_NODES - 1;

/**
 * A finite number as a plain decimal string without exponent, using its 15 significant digits (what a person typed), not the binary
 * expansion: 1.2 is "1.20000000000000", not 1.1999999999999999556.
 */
export function plainDecimal(n: number): string {
  const s = n.toPrecision(15).toLowerCase();
  if (!s.includes("e")) return s;
  const [mantissa, exponent] = s.split("e") as [string, string];
  const [whole, fraction = ""] = mantissa.split(".");
  const digits = `${whole}${fraction}`;
  const point = whole!.length + Number(exponent);
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${digits}${"0".repeat(point - digits.length)}`;
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** `level` in the feed's integer scale, rounded to nearest; undefined when it rounds to zero or exceeds the contract's bound. */
export function levelToRaw(level: number, decimals: number): bigint | undefined {
  if (!Number.isFinite(level) || level <= 0 || decimals < 0 || decimals > 18) return undefined;
  const raw = parseUnits(plainDecimal(level), decimals);
  return raw > 0n && raw <= MAX_ANSWER ? raw : undefined;
}

/** A health-factor level (a plain number such as 1.2) scaled 1e18. */
export function healthLevelWad(level: number): bigint | undefined {
  if (!Number.isFinite(level) || level <= 0 || level > 1e18) return undefined;
  const wad = parseUnits(plainDecimal(level), 18);
  return wad > 0n && wad <= 2n ** 128n - 1n ? wad : undefined;
}

const defaultDecimals = (_feed: Address, pair: string): number | undefined => (pair.toUpperCase().endsWith("/USD") ? 8 : undefined);

function priceSpec(c: Extract<KillCondition, { kind: "priceCross" }>, ctx: CompileContext): { spec?: PrimitiveSpec; reason?: string } {
  const feeds = ctx.feeds ?? CHAINLINK_FEEDS[ctx.network];
  const canonical = PAIR_ALIASES[c.pair] ?? c.pair;
  const entry = feeds[c.pair] ?? feeds[canonical];
  if (!entry) return { reason: `no Chainlink proxy for ${c.pair} on ${ctx.network}` };
  const feed = getAddress(entry.address);
  const decimals = (ctx.feedDecimals ?? defaultDecimals)(feed, canonical);
  if (decimals === undefined) return { reason: `decimals of the ${c.pair} feed are unknown` };
  const level = levelToRaw(c.level, decimals);
  if (level === undefined) return { reason: `level ${c.level} does not fit the ${c.pair} feed (${decimals} decimals)` };
  const secondary = ctx.secondary?.(c.pair);
  return {
    spec: {
      kind: "priceCross",
      pair: c.pair,
      feed,
      op: c.op,
      level,
      feedDecimals: decimals,
      maxStalenessSec: ctx.maxStalenessSec ?? DEFAULT_MAX_STALENESS_SEC,
      ...(secondary ? { secondary: { ...secondary, feed: getAddress(secondary.feed) } } : {}),
    },
  };
}

function conditionSpec(c: KillCondition, ctx: CompileContext): { spec?: PrimitiveSpec; reason?: string } {
  switch (c.kind) {
    case "priceCross":
      return priceSpec(c, ctx);
    case "healthFactorBelow": {
      if (!ctx.bonzoPool) return { reason: `no Bonzo pool on ${ctx.network}` };
      const levelWad = healthLevelWad(c.level);
      if (levelWad === undefined) return { reason: `health factor level ${c.level} is out of range` };
      return { spec: { kind: "healthFactorBelow", market: c.market, pool: getAddress(ctx.bonzoPool), levelWad } };
    }
    case "timeAfter":
      return { spec: { kind: "timeAfter", unix: c.unix } };
    case "drawdownBelow":
      return ctx.drawdownOnchain === false
        ? { reason: "the vault could not value its holdings at openTake, so an on-chain drawdown would never fire" }
        : { spec: { kind: "drawdownBelow", bps: c.bps } };
    case "evidence":
      return { reason: "evidence conditions read the evidence graph, which is off-chain" };
  }
}

/**
 * Splits a take's kill conditions into the primitives its rule module enforces on-chain and the conditions the watcher keeps enforcing.
 * Every condition lands in exactly one side, input order is preserved on both, and no feed or pool is ever invented: a condition the
 * chain cannot decide with a trusted source is left off-chain. On-chain conditions are alternatives (any of them exits).
 */
export function compileKillConditions(conditions: readonly KillCondition[], ctx: CompileContext): CompiledKillConditions {
  const limit = Math.max(0, Math.min(ctx.maxPrimitives ?? MAX_PRIMITIVES, MAX_PRIMITIVES));
  const placements: Placement[] = [];
  const onchain: PrimitiveSpec[] = [];
  const offchain: KillCondition[] = [];
  for (const condition of conditions) {
    const { spec, reason } = conditionSpec(condition, ctx);
    if (spec && onchain.length < limit) {
      onchain.push(spec);
      placements.push({ condition, enforcement: "onchain", spec });
    } else {
      offchain.push(condition);
      placements.push({ condition, enforcement: "offchain", reason: reason ?? `a rule module takes at most ${limit} conditions` });
    }
  }
  return { onchain, offchain, placements };
}
