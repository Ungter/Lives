// Helpers shared by every venue adapter: errors, slippage and price-impact math, the JSON-RPC-then-mirror reader, JSON param access.
import { isAddress, type Address, type Hex as ViemHex } from "viem";
import { createRpcClient } from "../lib/rpc.js";
import { mirrorClientFor } from "../lib/mirror.js";
import { systemClock } from "../lib/clock.js";
import type { Clock } from "../shared/ports.js";
import type { EvmAddress, JsonObject, JsonValue, Network, VenueId } from "../shared/schemas.js";
import type { EvmReader, VenueDeps } from "./types.js";

export const DEFAULT_SLIPPAGE_BPS = 100;
/** Exit routes are committed at open and executed in stress: allow more slippage than entries. */
export const DEFAULT_EXIT_SLIPPAGE_BPS = 200;
/** Default swap deadline when the caller gives none. */
export const DEFAULT_DEADLINE_SECONDS = 20 * 60;
/** Quotes should be refreshed after this long. */
export const QUOTE_TTL_MS = 30_000;

export class VenueError extends Error {
  readonly venue: VenueId;
  readonly code: string;
  constructor(venue: VenueId, code: string, message: string) {
    super(`${venue}: ${message}`);
    this.name = "VenueError";
    this.venue = venue;
    this.code = code;
  }
}

/** The venue does not exist on the requested network (PROPOSAL 11). */
export class VenueUnavailableError extends VenueError {
  constructor(venue: VenueId, network: Network, detail = "not available") {
    super(venue, "unavailable", `${detail} on ${network}`);
    this.name = "VenueUnavailableError";
  }
}

/** No pool / route exists for the pair at this size. */
export class NoRouteError extends VenueError {
  constructor(venue: VenueId, from: string, to: string, detail?: string) {
    super(venue, "no_route", `no route ${from} -> ${to}${detail ? ` (${detail})` : ""}`);
    this.name = "NoRouteError";
  }
}

/** A contract call reverted (no pool, paused, bad path). */
export class VenueRevertError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(`contract call reverted: ${detail}`);
    this.name = "VenueRevertError";
    this.detail = detail;
  }
}

/** Sending is gated by LIVE_TX=1 (PROPOSAL / docs/modules.md ground rules). */
export class LiveTxDisabledError extends VenueError {
  constructor(venue: VenueId, what: string) {
    super(venue, "live_tx_disabled", `${what} is disabled: set LIVE_TX=1 and run through the executor`);
    this.name = "LiveTxDisabledError";
  }
}

// ---------------------------------------------------------------------------
// Math
// ---------------------------------------------------------------------------

/** floor(amount * (10000 - bps) / 10000). */
export function applySlippage(amount: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) throw new RangeError(`invalid slippageBps: ${slippageBps}`);
  return (amount * BigInt(10_000 - slippageBps)) / 10_000n;
}

/**
 * Price impact in bps of a trade against a tiny reference trade on the same route:
 * impact = 1 - (out/in) / (refOut/refIn). Fees cancel because both trades pay them. Never negative; 0 when the reference is unusable.
 */
export function priceImpactBps(amountIn: bigint, amountOut: bigint, refIn: bigint, refOut: bigint): number {
  if (amountIn <= 0n || refIn <= 0n || refOut <= 0n) return 0;
  // ratio = (amountOut * refIn) / (amountIn * refOut), computed in 1e6-bps precision.
  const num = amountOut * refIn * 1_000_000n;
  const den = amountIn * refOut;
  const ratioPpm = num / den; // 1_000_000 == no impact
  const impactPpm = 1_000_000n - ratioPpm;
  if (impactPpm <= 0n) return 0;
  return Number(impactPpm) / 100; // ppm -> bps with 0.01 bps resolution
}

/** Reference amount used for the impact baseline: 0.1% of the trade, at least 1 base unit. */
export function referenceAmount(amountIn: bigint): bigint {
  const ref = amountIn / 1000n;
  return ref > 0n ? ref : 1n;
}

// ---------------------------------------------------------------------------
// JSON params
// ---------------------------------------------------------------------------

export function paramBigint(params: JsonObject | undefined, key: string): bigint | undefined {
  const v = params?.[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  throw new TypeError(`param ${key} must be a non-negative integer (string for big values)`);
}

export function paramNumber(params: JsonObject | undefined, key: string): number | undefined {
  const v = params?.[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  throw new TypeError(`param ${key} must be a number`);
}

export function paramString(params: JsonObject | undefined, key: string): string | undefined {
  const v = params?.[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  throw new TypeError(`param ${key} must be a string`);
}

export function paramBool(params: JsonObject | undefined, key: string): boolean | undefined {
  const v = params?.[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "boolean") return v;
  throw new TypeError(`param ${key} must be a boolean`);
}

export function jsonArray(v: JsonValue | undefined, what: string): JsonValue[] {
  if (!Array.isArray(v)) throw new TypeError(`${what} must be an array`);
  return v;
}

/** Unix seconds deadline: `params.deadline` (seconds) or now + 20 minutes. */
export function deadlineSeconds(clock: Clock, params?: JsonObject): bigint {
  const explicit = paramBigint(params, "deadline");
  if (explicit !== undefined) return explicit;
  return BigInt(Math.floor(clock.now() / 1000) + DEFAULT_DEADLINE_SECONDS);
}

export function clockOf(deps: VenueDeps): Clock {
  return deps.clock ?? systemClock;
}

export function isEvmAddress(value: string): value is EvmAddress {
  return isAddress(value, { strict: false });
}

// ---------------------------------------------------------------------------
// Reader: JSON-RPC first, mirror node /contracts/call as the fallback
// ---------------------------------------------------------------------------

const REVERT_RE = /revert|CONTRACT_REVERT|INVALID_SOLIDITY_ADDRESS|execution reverted/i;

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    const anyErr = error as Error & { shortMessage?: string; details?: string };
    return [anyErr.shortMessage, anyErr.details, error.message].filter(Boolean).join(" | ");
  }
  return String(error);
}

/**
 * Builds the read function for one network. Reverts are reported as VenueRevertError without fallback (a missing pool reverts on both).
 * Transport problems and relay blacklisting (Hashio refuses the mainnet QuoterV2, measured 2026-12-04) fall back to the mirror node.
 */
export function createEvmReader(network: Network, deps: VenueDeps): EvmReader {
  if (deps.evmRead) return deps.evmRead;
  let rpc = deps.rpc;
  let mirror = deps.mirror;
  // Targets the relay refused (blacklisted): go straight to the mirror node next time.
  const skipRpc = new Set<string>();
  let rateLimitedUntil = 0;
  // The public mirror node rate-limits /contracts/call hard (HTTP 429, measured on mainnet): serialize fallback reads with spacing.
  let gate: Promise<unknown> = Promise.resolve();
  const spaced = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = gate.then(fn, fn);
    gate = run.then(
      () => sleepMs(MIRROR_SPACING_MS),
      () => sleepMs(MIRROR_SPACING_MS),
    );
    return run;
  };

  return async (to, data) => {
    const key = to.toLowerCase();
    if (!skipRpc.has(key)) {
      rpc ??= createRpcClient(deps.env, network);
      try {
        const result = await rpc.call({ to: to as Address, data: data as ViemHex });
        if (result.data && result.data !== "0x") return result.data;
        throw new VenueRevertError("empty result");
      } catch (error) {
        if (error instanceof VenueRevertError) throw error;
        const message = messageOf(error);
        if (/blacklist/i.test(message)) skipRpc.add(key);
        else if (REVERT_RE.test(message)) throw new VenueRevertError(message.slice(0, 300));
        // fall through to the mirror node
      }
    }
    mirror ??= mirrorClientFor(deps.env, network);
    const m = mirror;
    return spaced(async () => {
      // Circuit breaker: after the retry budget was spent on HTTP 429, fail fast for a while instead of queueing more doomed retries.
      if (Date.now() < rateLimitedUntil) throw new VenueRateLimitedError(`mirror node /contracts/call is rate-limited on ${network}`);
      let res = await m.callContract({ to, data });
      for (let attempt = 0; !res.ok && /too many requests|429/i.test(res.error) && attempt < MIRROR_RETRIES; attempt++) {
        await sleepMs(500 * 2 ** attempt);
        res = await m.callContract({ to, data });
      }
      if (!res.ok && /too many requests|429/i.test(res.error)) {
        rateLimitedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
        throw new VenueRateLimitedError(`mirror node /contracts/call is rate-limited on ${network} (HTTP 429 after ${MIRROR_RETRIES} retries)`);
      }
      if (res.ok) return res.result as ViemHex;
      if (REVERT_RE.test(`${res.error} ${res.detail ?? ""}`)) throw new VenueRevertError(`${res.error} ${res.detail ?? ""}`.slice(0, 300));
      throw new Error(`read failed on ${network}: ${res.error} ${res.detail ?? ""}`.slice(0, 300));
    });
  };
}

const MIRROR_SPACING_MS = 250;
const MIRROR_RETRIES = 4;
const RATE_LIMIT_COOLDOWN_MS = 20_000;
const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `fn` over `items` and returns the fulfilled results; reverts are dropped, anything else is rethrown. */
export async function settleReads<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<Array<{ item: T; value: R }>> {
  const settled = await Promise.allSettled(items.map((item) => fn(item)));
  const out: Array<{ item: T; value: R }> = [];
  for (const [i, s] of settled.entries()) {
    if (s.status === "fulfilled") out.push({ item: items[i]!, value: s.value });
    else if (!(s.reason instanceof VenueRevertError)) throw s.reason;
  }
  return out;
}
/** The public mirror node refused reads with HTTP 429 beyond the retry budget (a transport condition, not a revert). */
export class VenueRateLimitedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VenueRateLimitedError";
  }
}
