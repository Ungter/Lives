// SaucerSwap V2 (Uniswap V3 style CLMM) adapter: QuoterV2.quoteExactInput quotes (RPC with mirror fallback: Hashio blacklists the mainnet
// QuoterV2), SwapRouter.exactInput calldata with HBAR wrap/unwrap multicalls, and full-range LP mint calldata.
import { z } from "zod";
import { decodeFunctionResult, encodeFunctionData, type Address, type Hex as ViemHex } from "viem";
import { resolveNetwork } from "../../config/networks.js";
import { fetchJson } from "../../lib/http.js";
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
  VenueRevertError,
  applySlippage,
  clockOf,
  createEvmReader,
  deadlineSeconds,
  paramBigint,
  paramNumber,
  priceImpactBps,
  referenceAmount,
  settleReads,
} from "../common.js";
import type { EvmReader, VenueDeps } from "../types.js";
import { positionManagerAbi, quoterV2Abi, v2FactoryAbi, v2RouterAbi, V2_FEE_TIERS, V2_TICK_SPACING, type V2FeeTier } from "./abis.js";
import { saucerSwapAddresses } from "./addresses.js";
import { encodeV2Path } from "./path.js";
import { assetIdForAddress, resolveToken, type ResolvedToken } from "./tokens.js";

const VENUE = "saucerswap_v2" as const;
export const SAUCERSWAP_V2_ACTIONS = ["swap", "quote", "addLiquidity"] as const;
/** V2 fee used when no pool probe is possible (testnet's only live pools use 0.30%). */
export const V2_DEFAULT_FEE = 3000;
/** Max tick of the Uniswap V3 math library; full range uses the largest multiple of the spacing below it. */
export const MAX_TICK = 887_272;
/** Overpay the HBAR-denominated mint fee by 10%: refundETH returns the excess in the same multicall. */
const MINT_FEE_BUFFER_PERCENT = 110n;

const ExchangeRateSchema = z.object({ current_rate: z.object({ cent_equivalent: z.number().positive(), hbar_equivalent: z.number().positive() }) }).passthrough();

export function fullRangeTicks(fee: number): { tickLower: number; tickUpper: number } {
  const spacing = V2_TICK_SPACING[fee as V2FeeTier];
  if (!spacing) throw new RangeError(`unknown V2 fee tier ${fee}`);
  const limit = Math.floor(MAX_TICK / spacing) * spacing;
  return { tickLower: -limit, tickUpper: limit };
}

/** Uniswap orders pool tokens by address (numeric). */
export function sortTokens(a: EvmAddress, b: EvmAddress): [EvmAddress, EvmAddress] {
  return BigInt(a) < BigInt(b) ? [a, b] : [b, a];
}

function assertAction(action: string): void {
  if (!(SAUCERSWAP_V2_ACTIONS as readonly string[]).includes(action)) throw new VenueError(VENUE, "unsupported_action", `action ${action} is not supported`);
}

function feesFromDetails(details: Record<string, unknown> | undefined, hops: number): number[] {
  const raw = details?.fees;
  if (Array.isArray(raw) && raw.length === hops && raw.every((f) => typeof f === "number" && Number.isInteger(f))) return raw as number[];
  return Array.from({ length: hops }, () => V2_DEFAULT_FEE);
}

interface RouteChoice {
  tokens: EvmAddress[];
  fees: number[];
  amountOut: bigint;
  gasEstimate: bigint;
}

export function createSaucerSwapV2Adapter(deps: VenueDeps): VenueAdapter {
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

  async function quotePath(network: Network, tokens: readonly EvmAddress[], fees: readonly number[], amountIn: bigint): Promise<{ amountOut: bigint; gasEstimate: bigint }> {
    const addrs = saucerSwapAddresses(deps.env, network);
    const path = encodeV2Path(tokens, fees);
    const data = encodeFunctionData({ abi: quoterV2Abi, functionName: "quoteExactInput", args: [path as ViemHex, amountIn] });
    const raw = await reader(network)(addrs.quoterV2, data);
    const [amountOut, , , gasEstimate] = decodeFunctionResult({ abi: quoterV2Abi, functionName: "quoteExactInput", data: raw });
    return { amountOut, gasEstimate };
  }

  /** Best fee tier for a single pool (highest output), or undefined when no tier has a pool with liquidity. */
  async function bestSingleHop(network: Network, a: EvmAddress, b: EvmAddress, amountIn: bigint): Promise<{ fee: number; amountOut: bigint; gasEstimate: bigint } | undefined> {
    const results = await settleReads(V2_FEE_TIERS, (fee) => quotePath(network, [a, b], [fee], amountIn));
    let best: { fee: number; amountOut: bigint; gasEstimate: bigint } | undefined;
    for (const { item: fee, value } of results) {
      if (value.amountOut <= 0n) continue;
      if (!best || value.amountOut > best.amountOut) best = { fee, ...value };
    }
    return best;
  }

  /** Direct pool first (best fee tier); otherwise route through WHBAR choosing the best tier per hop. */
  async function findRoute(network: Network, from: EvmAddress, to: EvmAddress, amountIn: bigint, whbar: EvmAddress): Promise<RouteChoice | undefined> {
    const direct = await bestSingleHop(network, from, to, amountIn);
    if (direct) return { tokens: [from, to], fees: [direct.fee], amountOut: direct.amountOut, gasEstimate: direct.gasEstimate };
    if (from.toLowerCase() === whbar.toLowerCase() || to.toLowerCase() === whbar.toLowerCase()) return undefined;
    const first = await bestSingleHop(network, from, whbar, amountIn);
    if (!first) return undefined;
    const second = await bestSingleHop(network, whbar, to, first.amountOut);
    if (!second) return undefined;
    const tokens = [from, whbar, to];
    const fees = [first.fee, second.fee];
    // Re-quote the composed path so amountOut is exactly what the router will compute.
    const total = await quotePath(network, tokens, fees, amountIn);
    return { tokens, fees, amountOut: total.amountOut, gasEstimate: total.gasEstimate };
  }

  async function mintFeeTinybar(network: Network): Promise<bigint | undefined> {
    try {
      const addrs = saucerSwapAddresses(deps.env, network);
      const raw = await reader(network)(addrs.v2Factory, encodeFunctionData({ abi: v2FactoryAbi, functionName: "mintFee" }));
      const tinycent = decodeFunctionResult({ abi: v2FactoryAbi, functionName: "mintFee", data: raw });
      const mirrorUrl = deps.mirror?.baseUrl ?? resolveNetwork(deps.env, network).mirrorUrl;
      const rate = await fetchJson(`${mirrorUrl}/api/v1/network/exchangerate`, { schema: ExchangeRateSchema, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
      // tinybar = tinycent / (cents per hbar) = tinycent * hbar_equivalent / cent_equivalent. Equivalents are integers on the mirror node.
      const { cent_equivalent: cents, hbar_equivalent: hbars } = rate.current_rate;
      const tinybar = (tinycent * BigInt(Math.round(hbars))) / BigInt(Math.round(cents));
      return (tinybar * MINT_FEE_BUFFER_PERCENT) / 100n;
    } catch {
      return undefined;
    }
  }

  function pair(network: Network, idIn: string, idOut: string): { tokenIn: ResolvedToken; tokenOut: ResolvedToken; whbar: EvmAddress } {
    const { whbar } = saucerSwapAddresses(deps.env, network);
    const tokenIn = resolveToken(VENUE, network, idIn, whbar);
    const tokenOut = resolveToken(VENUE, network, idOut, whbar);
    if (tokenIn.address.toLowerCase() === tokenOut.address.toLowerCase()) throw new VenueError(VENUE, "same_asset", `${idIn} -> ${idOut} is a wrap/unwrap, not a swap`);
    return { tokenIn, tokenOut, whbar };
  }

  function routeIds(network: Network, tokens: readonly EvmAddress[], nativeIn: boolean, nativeOut: boolean): string[] {
    return tokens.map((t, i) => (i === 0 && nativeIn ? "HBAR" : i === tokens.length - 1 && nativeOut ? "HBAR" : assetIdForAddress(network, t)));
  }

  async function quoteSwap(request: QuoteRequest): Promise<Quote> {
    const network = request.network;
    if (!request.assetOut) throw new VenueError(VENUE, "bad_request", "assetOut is required");
    const amountIn = BigInt(request.amountIn);
    if (amountIn <= 0n) throw new VenueError(VENUE, "bad_request", "amountIn must be positive");
    const { tokenIn, tokenOut, whbar } = pair(network, request.assetIn, request.assetOut);
    const route = await findRoute(network, tokenIn.address, tokenOut.address, amountIn, whbar);
    if (!route) throw new NoRouteError(VENUE, request.assetIn, request.assetOut, "no V2 pool with liquidity in any fee tier");

    const ref = referenceAmount(amountIn);
    let refOut = 0n;
    try {
      refOut = (await quotePath(network, route.tokens, route.fees, ref)).amountOut;
    } catch (error) {
      if (!(error instanceof VenueRevertError)) throw error;
    }
    const slippage = request.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const path = encodeV2Path(route.tokens, route.fees);
    return QuoteSchema.parse({
      venue: VENUE,
      action: "swap",
      assetIn: request.assetIn,
      assetOut: request.assetOut,
      amountIn: amountIn.toString(),
      amountOut: route.amountOut.toString(),
      minAmountOut: applySlippage(route.amountOut, slippage).toString(),
      priceImpactBps: priceImpactBps(amountIn, route.amountOut, ref, refOut),
      route: routeIds(network, route.tokens, tokenIn.native, tokenOut.native),
      expiresAt: clock.now() + QUOTE_TTL_MS,
      details: {
        path,
        fees: route.fees,
        tokens: [...route.tokens],
        router: saucerSwapAddresses(deps.env, network).v2Router,
        quoterGasEstimate: route.gasEstimate.toString(),
        native: tokenIn.native ? "in" : tokenOut.native ? "out" : "none",
        slippageBps: slippage,
        referenceAmountIn: ref.toString(),
        referenceAmountOut: refOut.toString(),
      },
    });
  }

  async function quoteAddLiquidity(request: QuoteRequest): Promise<Quote> {
    const network = request.network;
    if (!request.assetOut) throw new VenueError(VENUE, "bad_request", "assetOut (the pool's other asset) is required");
    const amountIn = BigInt(request.amountIn);
    if (amountIn <= 0n) throw new VenueError(VENUE, "bad_request", "amountIn must be positive");
    const { tokenIn, tokenOut } = pair(network, request.assetIn, request.assetOut);
    if (tokenIn.native && tokenOut.native) throw new VenueError(VENUE, "bad_request", "both sides native");

    // The pool must exist: pick the fee tier with the best spot price for this size unless the caller fixed one.
    const fixedFee = paramNumber(request.params, "fee");
    const probe = fixedFee
      ? await quotePath(network, [tokenIn.address, tokenOut.address], [fixedFee], amountIn).then((q) => ({ fee: fixedFee, amountOut: q.amountOut, gasEstimate: q.gasEstimate })).catch((e: unknown) => {
          if (e instanceof VenueRevertError) return undefined;
          throw e;
        })
      : await bestSingleHop(network, tokenIn.address, tokenOut.address, amountIn);
    if (!probe) throw new NoRouteError(VENUE, request.assetIn, request.assetOut, "no V2 pool to add liquidity to");
    const fee = probe.fee;
    const ticks = fullRangeTicks(fee);
    const tickLower = paramNumber(request.params, "tickLower") ?? ticks.tickLower;
    const tickUpper = paramNumber(request.params, "tickUpper") ?? ticks.tickUpper;
    if (tickLower >= tickUpper) throw new VenueError(VENUE, "bad_request", "tickLower must be below tickUpper");
    const spacing = V2_TICK_SPACING[fee as V2FeeTier];
    if (tickLower % spacing !== 0 || tickUpper % spacing !== 0) throw new VenueError(VENUE, "bad_request", `ticks must be multiples of ${spacing} for fee ${fee}`);

    const counterpart = paramBigint(request.params, "amountOut") ?? probe.amountOut;
    const [token0, token1] = sortTokens(tokenIn.address, tokenOut.address);
    const inIsToken0 = token0.toLowerCase() === tokenIn.address.toLowerCase();
    const amount0Desired = inIsToken0 ? amountIn : counterpart;
    const amount1Desired = inIsToken0 ? counterpart : amountIn;
    const slippage = request.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const mintFee = await mintFeeTinybar(network);
    return QuoteSchema.parse({
      venue: VENUE,
      action: "addLiquidity",
      assetIn: request.assetIn,
      assetOut: request.assetOut,
      amountIn: amountIn.toString(),
      amountOut: counterpart.toString(),
      minAmountOut: applySlippage(counterpart, slippage).toString(),
      priceImpactBps: 0,
      route: [request.assetIn, request.assetOut],
      expiresAt: clock.now() + QUOTE_TTL_MS,
      details: {
        fee,
        tickLower,
        tickUpper,
        token0,
        token1,
        amount0Desired: amount0Desired.toString(),
        amount1Desired: amount1Desired.toString(),
        amount0Min: applySlippage(amount0Desired, slippage).toString(),
        amount1Min: applySlippage(amount1Desired, slippage).toString(),
        nativeSide: tokenIn.native ? "in" : tokenOut.native ? "out" : "none",
        mintFeeTinybar: mintFee === undefined ? null : mintFee.toString(),
        mintFeeKnown: mintFee !== undefined,
        // Token allowances for the mint go to the position manager; the LP NFT token must be associated with the recipient.
        spender: saucerSwapAddresses(deps.env, network).positionManager,
        lpNftTokenId: saucerSwapAddresses(deps.env, network).ids.lpNftTokenId,
        slippageBps: slippage,
      },
    });
  }

  function buildSwap(req: BuildTxRequest, quote: Quote): TxRequest {
    const network = req.network;
    const addrs = saucerSwapAddresses(deps.env, network);
    const route = quote.route;
    if (route.length < 2) throw new VenueError(VENUE, "bad_request", "quote has no route");
    const nativeIn = route[0] === "HBAR";
    const nativeOut = route[route.length - 1] === "HBAR";
    if (nativeIn && nativeOut) throw new VenueError(VENUE, "bad_request", "HBAR -> HBAR route");
    const tokens = route.map((id, i) => resolveToken(VENUE, network, (i === 0 && nativeIn) || (i === route.length - 1 && nativeOut) ? "HBAR" : id, addrs.whbar).address);
    const fees = feesFromDetails(quote.details, tokens.length - 1);
    const path = encodeV2Path(tokens, fees) as ViemHex;
    const amountIn = BigInt(quote.amountIn);
    const amountOutMinimum = BigInt(quote.minAmountOut);
    const deadline = deadlineSeconds(clock, req.params);
    const account = req.account as Address;
    const swapTo = (recipient: Address): ViemHex =>
      encodeFunctionData({ abi: v2RouterAbi, functionName: "exactInput", args: [{ path, recipient, deadline, amountIn, amountOutMinimum }] });

    if (nativeIn) {
      // exactInput pays WHBAR from msg.value; refundETH returns unused HBAR.
      const calldata = encodeFunctionData({
        abi: v2RouterAbi,
        functionName: "multicall",
        args: [[swapTo(account), encodeFunctionData({ abi: v2RouterAbi, functionName: "refundETH" })]],
      });
      return TxRequestSchema.parse({ target: addrs.v2Router, calldata, value: amountIn.toString() });
    }
    if (nativeOut) {
      // recipient = the router so unwrapWHBAR can pay the HBAR to the account (docs: swap-tokens-for-hbar).
      const calldata = encodeFunctionData({
        abi: v2RouterAbi,
        functionName: "multicall",
        args: [[swapTo(addrs.v2Router as Address), encodeFunctionData({ abi: v2RouterAbi, functionName: "unwrapWHBAR", args: [amountOutMinimum, account] })]],
      });
      return TxRequestSchema.parse({ target: addrs.v2Router, calldata, value: "0" });
    }
    return TxRequestSchema.parse({ target: addrs.v2Router, calldata: swapTo(account), value: "0" });
  }

  return {
    id: VENUE,
    networks: ["testnet", "mainnet"],
    actions: SAUCERSWAP_V2_ACTIONS,
    executionKind: "evm",

    async quote(request: QuoteRequest): Promise<Quote> {
      assertAction(request.action);
      return request.action === "addLiquidity" ? quoteAddLiquidity(request) : quoteSwap(request);
    },

    async buildTx(request: BuildTxRequest): Promise<TxRequest> {
      const req = BuildTxRequestSchema.parse(request);
      assertAction(req.action);
      const quote = req.quote;
      if (!quote) throw new VenueError(VENUE, "bad_request", "buildTx needs the quote returned by quote()");
      if (quote.venue !== VENUE) throw new VenueError(VENUE, "bad_request", `quote belongs to ${quote.venue}`);
      if (req.action === "addLiquidity") return buildAddLiquidity(req, quote);
      return buildSwap(req, quote);
    },

    async exitRoute(leg, network): Promise<ExitRoute> {
      const addrs = saucerSwapAddresses(deps.env, network);
      const from = resolveToken(VENUE, network, leg.asset, addrs.whbar);
      const usdc = resolveToken(VENUE, network, "USDC", addrs.whbar);
      if (from.address.toLowerCase() === usdc.address.toLowerCase()) {
        return ExitRouteSchema.parse({ venue: VENUE, adapter: addrs.v2Router, assets: ["USDC"], maxSlippageBps: 0 });
      }
      // Pick live fee tiers with a small probe; fall back to the default tier when the read fails.
      const hubless = from.address.toLowerCase() === addrs.whbar.toLowerCase();
      const tokens: EvmAddress[] = hubless ? [from.address, usdc.address] : [from.address, addrs.whbar, usdc.address];
      const fees: number[] = [];
      for (let i = 0; i < tokens.length - 1; i++) {
        const a = tokens[i]!;
        const b = tokens[i + 1]!;
        const decimals = i === 0 ? from.asset.decimals : 8;
        const probeAmount = 10n ** BigInt(Math.max(decimals - 2, 3));
        let fee = V2_DEFAULT_FEE;
        try {
          fee = (await bestSingleHop(network, a, b, probeAmount))?.fee ?? V2_DEFAULT_FEE;
        } catch {
          // unreachable RPC: keep the default tier
        }
        fees.push(fee);
      }
      return ExitRouteSchema.parse({
        venue: VENUE,
        adapter: addrs.v2Router,
        path: encodeV2Path(tokens, fees),
        assets: routeIds(network, tokens, from.native, false),
        maxSlippageBps: DEFAULT_EXIT_SLIPPAGE_BPS,
      });
    },
  };

  function buildAddLiquidity(req: BuildTxRequest, quote: Quote): TxRequest {
    const addrs = saucerSwapAddresses(deps.env, req.network);
    const d = quote.details ?? {};
    const big = (key: string): bigint => {
      const v = d[key];
      if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
      throw new VenueError(VENUE, "bad_request", `quote.details.${key} missing`);
    };
    const num = (key: string): number => {
      const v = d[key];
      if (typeof v === "number" && Number.isInteger(v)) return v;
      throw new VenueError(VENUE, "bad_request", `quote.details.${key} missing`);
    };
    const addr = (key: string): Address => {
      const v = d[key];
      if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)) return v as Address;
      throw new VenueError(VENUE, "bad_request", `quote.details.${key} missing`);
    };
    const mint = encodeFunctionData({
      abi: positionManagerAbi,
      functionName: "mint",
      args: [
        {
          token0: addr("token0"),
          token1: addr("token1"),
          fee: num("fee"),
          tickLower: num("tickLower"),
          tickUpper: num("tickUpper"),
          amount0Desired: big("amount0Desired"),
          amount1Desired: big("amount1Desired"),
          amount0Min: big("amount0Min"),
          amount1Min: big("amount1Min"),
          recipient: req.account as Address,
          deadline: deadlineSeconds(clock, req.params),
        },
      ],
    });
    // HBAR side (if any) is sent as msg.value together with the HBAR-denominated mint fee; refundETH returns the excess.
    const nativeSide = d.nativeSide;
    const nativeAmount = nativeSide === "in" ? BigInt(quote.amountIn) : nativeSide === "out" ? BigInt(quote.amountOut) : 0n;
    const feeRaw = paramBigint(req.params, "mintFeeTinybar") ?? (typeof d.mintFeeTinybar === "string" ? BigInt(d.mintFeeTinybar) : undefined);
    if (feeRaw === undefined) throw new VenueError(VENUE, "mint_fee_unknown", "mint fee could not be read; pass params.mintFeeTinybar");
    const value = nativeAmount + feeRaw;
    const calldata = encodeFunctionData({
      abi: positionManagerAbi,
      functionName: "multicall",
      args: [[mint, encodeFunctionData({ abi: positionManagerAbi, functionName: "refundETH" })]],
    });
    return TxRequestSchema.parse({ target: addrs.positionManager, calldata, value: value.toString() });
  }
}

