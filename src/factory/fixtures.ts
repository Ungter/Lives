// Shared fixtures of the factory tests: the sample kill-condition sets the real end-to-end run, the snapshots and the mocked pipeline tests use.
import { getAddress } from "viem";
import type { KillCondition } from "../shared/schemas.js";
import { treeFor, type PrimitiveSpec } from "../rules/spec.js";

export const FEED = getAddress("0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a");
export const POOL = getAddress("0xf67dbe9bd1b331ca9c9ceb1f6f2f4ae0eac4ebc2");
export const TAKE_ID = `0x${"ab".repeat(32)}`;
export const VAULT = getAddress("0x00000000000000000000000000000000000a11ce");
export const RULE_FACTORY = getAddress("0x00000000000000000000000000000000000fac70");

/** A price level, a health factor, a deadline and a drawdown: one condition of every on-chain kind. */
export const SAMPLE_SPECS: PrimitiveSpec[] = [
  { kind: "priceCross", pair: "HBAR/USD", feed: FEED, op: "<", level: 5_000_000n, feedDecimals: 8, maxStalenessSec: 88_200 },
  { kind: "healthFactorBelow", market: "bonzo", pool: POOL, levelWad: 1_200_000_000_000_000_000n },
  { kind: "timeAfter", unix: 1_900_000_000 },
  { kind: "drawdownBelow", bps: 2000 },
];

export const sampleTree = () => treeFor(SAMPLE_SPECS);

/** The same four conditions as the take's kill conditions (what `compileKillConditions` turns into SAMPLE_SPECS on testnet). */
export const SAMPLE_CONDITIONS: KillCondition[] = [
  { kind: "priceCross", pair: "HBAR/USD", op: "<", level: 0.05 },
  { kind: "healthFactorBelow", market: "bonzo", level: 1.2 },
  { kind: "timeAfter", unix: 1_900_000_000 },
  { kind: "drawdownBelow", bps: 2000 },
] as KillCondition[];
