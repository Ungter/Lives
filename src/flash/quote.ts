// SaucerSwap V1 router quotes (Uniswap v2 getAmountsOut / getAmountsIn), direct or through WHBAR.
import { zeroAddress, type Address } from "viem";
import type { Env } from "../config/env.js";
import { toEvmAddress } from "../lib/rpc.js";
import { routerAbi } from "./abis.js";
import type { FlashDeps } from "./deps.js";

export const SAUCERSWAP_V1_ROUTER_TESTNET = "0.0.19264";

export function routerAddress(env: Env): Address {
  return toEvmAddress(env.SAUCERSWAP_V1_ROUTER_TESTNET ?? SAUCERSWAP_V1_ROUTER_TESTNET) as Address;
}

export interface RouteQuote {
  /** Intermediate token, or the zero address for a direct pair (the contract's SwapRoute.via). */
  via: Address;
  /** exact-in: expected output; exact-out: required input. */
  amount: bigint;
}

function pathFor(tokenIn: Address, tokenOut: Address, via: Address): Address[] {
  return via === zeroAddress ? [tokenIn, tokenOut] : [tokenIn, via, tokenOut];
}

async function bestRoute(
  candidates: readonly Address[],
  read: (via: Address) => Promise<bigint>,
  better: (a: bigint, b: bigint) => boolean,
): Promise<RouteQuote | undefined> {
  let best: RouteQuote | undefined;
  for (const via of candidates) {
    try {
      const amount = await read(via);
      if (amount > 0n && (!best || better(amount, best.amount))) best = { via, amount };
    } catch {
      // pair missing or no liquidity on this hop
    }
  }
  return best;
}

/** Best output for an exact input over the direct pair and the WHBAR hop. */
export async function quoteExactIn(deps: FlashDeps, tokenIn: Address, tokenOut: Address, amountIn: bigint, whbar?: Address): Promise<RouteQuote | undefined> {
  const router = routerAddress(deps.env);
  const via = candidateHops(tokenIn, tokenOut, whbar);
  return bestRoute(
    via,
    async (hop) => {
      const amounts = await deps.rpc.readContract({ address: router, abi: routerAbi, functionName: "getAmountsOut", args: [amountIn, pathFor(tokenIn, tokenOut, hop)] });
      return amounts[amounts.length - 1] ?? 0n;
    },
    (a, b) => a > b,
  );
}

/** Cheapest input for an exact output over the direct pair and the WHBAR hop. */
export async function quoteExactOut(deps: FlashDeps, tokenIn: Address, tokenOut: Address, amountOut: bigint, whbar?: Address): Promise<RouteQuote | undefined> {
  const router = routerAddress(deps.env);
  const via = candidateHops(tokenIn, tokenOut, whbar);
  return bestRoute(
    via,
    async (hop) => {
      const amounts = await deps.rpc.readContract({ address: router, abi: routerAbi, functionName: "getAmountsIn", args: [amountOut, pathFor(tokenIn, tokenOut, hop)] });
      return amounts[0] ?? 0n;
    },
    (a, b) => a < b,
  );
}

function candidateHops(tokenIn: Address, tokenOut: Address, whbar?: Address): Address[] {
  const hops: Address[] = [zeroAddress];
  if (whbar && whbar.toLowerCase() !== tokenIn.toLowerCase() && whbar.toLowerCase() !== tokenOut.toLowerCase()) hops.push(whbar);
  return hops;
}
