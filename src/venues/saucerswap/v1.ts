// SaucerSwap V1 (Uniswap V2 style) adapter: getAmountsOut quotes over eth_call (RPC, mirror fallback), swapExact* calldata with WHBAR handling.
import { decodeFunctionResult, encodeFunctionData, type Address } from "viem";
import type { VenueAdapter } from "../../shared/ports.js";
import {
  BuildTxRequestSchema,
  ExitRouteSchema,
  QuoteSchema,
  TxRequestSchema,
  type BuildTxRequest,
  type EvmAddress,
  type ExitRoute,
  type Network,
  type Quote,
  type QuoteRequest,
  type TxRequest,
} from "../../shared/schemas.js";
import {
  DEFAULT_EXIT_SLIPPAGE_BPS,
  DEFAULT_SLIPPAGE_BPS,
  NoRouteError,
  QUOTE_TTL_MS,
  VenueError,
  applySlippage,
  clockOf,
  createEvmReader,
  deadlineSeconds,
  paramBool,
  priceImpactBps,
  referenceAmount,
  settleReads,
  VenueRevertError,
} from "../common.js";
import type { EvmReader, VenueDeps } from "../types.js";
import { saucerSwapAddresses } from "./addresses.js";
import { v1RouterAbi } from "./abis.js";
import { encodeV1PackedPath } from "./path.js";
import { assetIdForAddress, resolveToken, type ResolvedToken } from "./tokens.js";

const VENUE = "saucerswap_v1" as const;

export const SAUCERSWAP_V1_ACTIONS = ["swap", "quote"] as const;

function assertSwapAction(action: string): void {
  if (!(SAUCERSWAP_V1_ACTIONS as readonly string[]).includes(action)) throw new VenueError(VENUE, "unsupported_action", `action ${action} is not supported (swap only)`);
}

/** Candidate router paths: the direct pair, plus a hop through WHBAR when neither side is WHBAR. */
export function v1CandidatePaths(from: EvmAddress, to: EvmAddress, whbar: EvmAddress): EvmAddress[][] {
  const direct = [from, to];
  if (from.toLowerCase() === whbar.toLowerCase() || to.toLowerCase() === whbar.toLowerCase()) return [direct];
  return [direct, [from, whbar, to]];
}

/** Asset IDs along a router path; the ends read HBAR when the swap enters/leaves native HBAR. */
export function v1RouteIds(network: Network, path: readonly EvmAddress[], nativeIn: boolean, nativeOut: boolean): string[] {
  return path.map((address, i) => {
    if (i === 0 && nativeIn) return "HBAR";
    if (i === path.length - 1 && nativeOut) return "HBAR";
    return assetIdForAddress(network, address);
  });
}

export function createSaucerSwapV1Adapter(deps: VenueDeps): VenueAdapter {
  const clock = clockOf(deps);
  const readers = new Map<Network, EvmReader>();
  const reader = (network: Network): EvmReader => {
    let r = readers.get(network);
    if (!r) {
      r = createEvmReader(network, deps);
      readers.set(network, r);
    }
    return r;
  };

  async function amountsOut(network: Network, path: readonly EvmAddress[], amountIn: bigint): Promise<bigint> {
    const addrs = saucerSwapAddresses(deps.env, network);
    const data = encodeFunctionData({ abi: v1RouterAbi, functionName: "getAmountsOut", args: [amountIn, path as readonly Address[]] });
    const raw = await reader(network)(addrs.v1Router, data);
    const amounts = decodeFunctionResult({ abi: v1RouterAbi, functionName: "getAmountsOut", data: raw });
    const last = amounts[amounts.length - 1];
    if (last === undefined) throw new VenueRevertError("empty getAmountsOut result");
    return last;
  }

  function resolvePair(network: Network, idIn: string, idOut: string): { tokenIn: ResolvedToken; tokenOut: ResolvedToken; whbar: EvmAddress } {
    const { whbar } = saucerSwapAddresses(deps.env, network);
    const tokenIn = resolveToken(VENUE, network, idIn, whbar);
    const tokenOut = resolveToken(VENUE, network, idOut, whbar);
    if (tokenIn.address.toLowerCase() === tokenOut.address.toLowerCase()) {
      throw new VenueError(VENUE, "same_asset", `${idIn} -> ${idOut} is a wrap/unwrap, not a swap`);
    }
    return { tokenIn, tokenOut, whbar };
  }

  return {
    id: VENUE,
    networks: ["testnet", "mainnet"],
    actions: SAUCERSWAP_V1_ACTIONS,
    executionKind: "evm",

    async quote(request: QuoteRequest): Promise<Quote> {
      assertSwapAction(request.action);
      const network = request.network;
      if (!request.assetOut) throw new VenueError(VENUE, "bad_request", "assetOut is required");
      const amountIn = BigInt(request.amountIn);
      if (amountIn <= 0n) throw new VenueError(VENUE, "bad_request", "amountIn must be positive");
      const { tokenIn, tokenOut, whbar } = resolvePair(network, request.assetIn, request.assetOut);

      const paths = v1CandidatePaths(tokenIn.address, tokenOut.address, whbar);
      const results = await settleReads(paths, (path) => amountsOut(network, path, amountIn));
      const viable = results.filter((r) => r.value > 0n).sort((a, b) => (a.value === b.value ? 0 : a.value > b.value ? -1 : 1));
      const best = viable[0];
      if (!best) throw new NoRouteError(VENUE, request.assetIn, request.assetOut, "no V1 pool with liquidity");

      const ref = referenceAmount(amountIn);
      let refOut = 0n;
      try {
        refOut = await amountsOut(network, best.item, ref);
      } catch (error) {
        if (!(error instanceof VenueRevertError)) throw error;
      }
      const slippage = request.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
      const amountOut = best.value;
      return QuoteSchema.parse({
        venue: VENUE,
        action: "swap",
        assetIn: request.assetIn,
        assetOut: request.assetOut,
        amountIn: amountIn.toString(),
        amountOut: amountOut.toString(),
        minAmountOut: applySlippage(amountOut, slippage).toString(),
        priceImpactBps: priceImpactBps(amountIn, amountOut, ref, refOut),
        route: v1RouteIds(network, best.item, tokenIn.native, tokenOut.native),
        expiresAt: clock.now() + QUOTE_TTL_MS,
        details: {
          path: [...best.item],
          router: saucerSwapAddresses(deps.env, network).v1Router,
          native: tokenIn.native ? "in" : tokenOut.native ? "out" : "none",
          slippageBps: slippage,
          referenceAmountIn: ref.toString(),
          referenceAmountOut: refOut.toString(),
        },
      });
    },

    async buildTx(request: BuildTxRequest): Promise<TxRequest> {
      const req = BuildTxRequestSchema.parse(request);
      assertSwapAction(req.action);
      const quote = req.quote;
      if (!quote) throw new VenueError(VENUE, "bad_request", "buildTx needs the quote returned by quote()");
      if (quote.venue !== VENUE) throw new VenueError(VENUE, "bad_request", `quote belongs to ${quote.venue}`);
      const network = req.network;
      const addrs = saucerSwapAddresses(deps.env, network);
      const route = quote.route;
      if (route.length < 2) throw new VenueError(VENUE, "bad_request", "quote has no route");
      const nativeIn = route[0] === "HBAR";
      const nativeOut = route[route.length - 1] === "HBAR";
      const path = route.map((id, i) => {
        const isNativeEnd = (i === 0 && nativeIn) || (i === route.length - 1 && nativeOut);
        return resolveToken(VENUE, network, isNativeEnd ? "HBAR" : id, addrs.whbar).address;
      });
      const amountIn = BigInt(quote.amountIn);
      const amountOutMin = BigInt(quote.minAmountOut);
      const deadline = deadlineSeconds(clock, req.params);
      const feeOnTransfer = paramBool(req.params, "feeOnTransfer") ?? false;
      const to = req.account as Address;
      const pathArg = path as readonly Address[];

      let calldata: `0x${string}`;
      let value = 0n;
      if (nativeIn && nativeOut) throw new VenueError(VENUE, "bad_request", "HBAR -> HBAR route");
      if (nativeIn) {
        // msg.value is in tinybars: amountIn of HBAR is already in 8-dp base units.
        value = amountIn;
        calldata = feeOnTransfer
          ? encodeFunctionData({ abi: v1RouterAbi, functionName: "swapExactETHForTokensSupportingFeeOnTransferTokens", args: [amountOutMin, pathArg, to, deadline] })
          : encodeFunctionData({ abi: v1RouterAbi, functionName: "swapExactETHForTokens", args: [amountOutMin, pathArg, to, deadline] });
      } else if (nativeOut) {
        calldata = feeOnTransfer
          ? encodeFunctionData({ abi: v1RouterAbi, functionName: "swapExactTokensForETHSupportingFeeOnTransferTokens", args: [amountIn, amountOutMin, pathArg, to, deadline] })
          : encodeFunctionData({ abi: v1RouterAbi, functionName: "swapExactTokensForETH", args: [amountIn, amountOutMin, pathArg, to, deadline] });
      } else {
        calldata = feeOnTransfer
          ? encodeFunctionData({ abi: v1RouterAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens", args: [amountIn, amountOutMin, pathArg, to, deadline] })
          : encodeFunctionData({ abi: v1RouterAbi, functionName: "swapExactTokensForTokens", args: [amountIn, amountOutMin, pathArg, to, deadline] });
      }
      return TxRequestSchema.parse({ target: addrs.v1Router, calldata, value: value.toString() });
    },

    async exitRoute(leg, network): Promise<ExitRoute> {
      const { whbar, v1Router } = saucerSwapAddresses(deps.env, network);
      const from = resolveToken(VENUE, network, leg.asset, whbar);
      const usdc = resolveToken(VENUE, network, "USDC", whbar);
      if (from.address.toLowerCase() === usdc.address.toLowerCase()) {
        return ExitRouteSchema.parse({ venue: VENUE, adapter: v1Router, assets: ["USDC"], maxSlippageBps: 0 });
      }
      const path = v1CandidatePaths(from.address, usdc.address, whbar).at(-1)!;
      return ExitRouteSchema.parse({
        venue: VENUE,
        adapter: v1Router,
        path: encodeV1PackedPath(path),
        assets: v1RouteIds(network, path, from.native, false),
        maxSlippageBps: DEFAULT_EXIT_SLIPPAGE_BPS,
      });
    },
  };
}
