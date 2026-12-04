// Receipt accounting (PROPOSAL 6.4): actual amounts in and out come from the transaction record, not from quotes.
import type { Amount, JsonObject } from "../shared/schemas.js";
import type { SendResult } from "./types.js";

export type Amounts = Record<string, Amount>;

const add = (acc: Map<string, bigint>, key: string, value: bigint): void => void acc.set(key, (acc.get(key) ?? 0n) + value);

/**
 * Net balance change of the watched accounts: positive -> `in:<asset>`, negative -> `out:<asset>` (absolute value).
 * The payer's transaction fee is added back to its HBAR balance so a swap's `out:HBAR` is the swap amount, not amount + fee.
 */
export function accountingFromResult(
  result: Pick<SendResult, "balanceChanges" | "feeTinybar">,
  watched: readonly string[],
  payer: string | undefined,
  resolveAsset: (ref: string) => string = (r) => r,
): Amounts {
  const net = new Map<string, bigint>();
  for (const c of result.balanceChanges) {
    if (!watched.includes(c.account)) continue;
    add(net, resolveAsset(c.asset), BigInt(c.amount));
  }
  if (payer && watched.includes(payer) && result.feeTinybar) add(net, resolveAsset("HBAR"), BigInt(result.feeTinybar));
  const out: Amounts = {};
  for (const [asset, delta] of [...net.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (delta > 0n) out[`in:${asset}`] = delta.toString();
    else if (delta < 0n) out[`out:${asset}`] = (-delta).toString();
  }
  return out;
}

/** Sums two amount maps key by key (a leg accumulates the amounts of all its steps). */
export function addAmounts(a: Amounts | undefined, b: Amounts | undefined): Amounts {
  const out: Amounts = { ...(a ?? {}) };
  for (const [k, v] of Object.entries(b ?? {})) out[k] = (BigInt(out[k] ?? "0") + BigInt(v)).toString();
  return out;
}

/** Amount of `asset` a leg ended up holding: received, else (for supplies and LPs) what it put in. */
export function heldAmount(entry: Amounts | undefined, asset: string): bigint {
  const inAmt = BigInt(entry?.[`in:${asset}`] ?? "0");
  if (inAmt > 0n) return inAmt;
  return BigInt(entry?.[`out:${asset}`] ?? "0");
}

/** Simulated amounts of a dry run from the quote the step carries (minAmountOut: the guaranteed floor). */
export function amountsFromQuote(quote: JsonObject | undefined): Amounts {
  if (!quote) return {};
  const out: Amounts = {};
  const assetIn = typeof quote.assetIn === "string" ? quote.assetIn : undefined;
  const assetOut = typeof quote.assetOut === "string" ? quote.assetOut : undefined;
  const amountIn = typeof quote.amountIn === "string" ? quote.amountIn : undefined;
  const minOut = typeof quote.minAmountOut === "string" ? quote.minAmountOut : undefined;
  if (assetIn && amountIn && /^\d+$/.test(amountIn)) out[`out:${assetIn}`] = amountIn;
  if (assetOut && minOut && /^\d+$/.test(minOut)) out[`in:${assetOut}`] = minOut;
  return out;
}

/** Cost basis key stored next to the amounts on a leg: USD at entry, in millionths (integer). */
export const COST_USD_MICROS = "costUsdMicros";
