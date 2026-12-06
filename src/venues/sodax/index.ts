// SODAX adapter (mainnet only): cross-network swaps, bridge in/out, and money-market supply/borrow/repay/withdraw through @sodax/sdk.
// SODAX is an async-intent venue: the plan carries step params, the executor calls `intent.submit` (LIVE_TX=1 only) and polls `intent.status`.
// This adapter never submits on its own. Quotes use the solver (`swaps.getQuote`); bridge and money-market "quotes" are 1:1 receipts
// (bridge fee and money-market rates are [verify] against the SDK's bridge/moneyMarket services before live use).
import { assetEvmAddress, getCatalog } from "../../catalog/index.js";
import type { VenueAdapter } from "../../shared/ports.js";
import {
  BuildTxRequestSchema,
  ExitRouteSchema,
  QuoteSchema,
  type BuildTxRequest,
  type CatalogAsset,
  type ExitRoute,
  type Quote,
  type QuoteRequest,
  type TxRequest,
} from "../../shared/schemas.js";
import {
  DEFAULT_EXIT_SLIPPAGE_BPS,
  DEFAULT_SLIPPAGE_BPS,
  LiveTxDisabledError,
  NoRouteError,
  QUOTE_TTL_MS,
  VenueError,
  VenueUnavailableError,
  applySlippage,
  clockOf,
  paramNumber,
  paramString,
  priceImpactBps,
  referenceAmount,
} from "../common.js";
import type { VenueDeps } from "../types.js";
import { SODAX_HEDERA_CHAIN, createSdkSodaxGateway, type SodaxGateway } from "./gateway.js";
import type { Env } from "../../config/env.js";
import { createLogger } from "../../lib/log.js";
import type { Network } from "../../shared/schemas.js";
import { hederaMainnetWalletFromEnv, mirrorAssociationCheck } from "./wallet.js";

const VENUE = "sodax" as const;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export const SODAX_ACTIONS = ["swap", "bridgeIn", "bridgeOut", "supply", "borrow", "repay", "withdraw"] as const;
export type SodaxAction = (typeof SODAX_ACTIONS)[number];
const MONEY_MARKET_ACTIONS: readonly string[] = ["supply", "borrow", "repay", "withdraw"];

export { SODAX_HEDERA_CHAIN, LIMIT_ORDER_PARAM, SPOKE_INTENT_PREFIX, createSdkSodaxGateway, encodeLimitOrderIntent, encodeSwapIntent } from "./gateway.js";
export { createHederaEvmWallet, hederaMainnetWalletFromEnv, type HederaEvmWallet, type HederaEvmRpc } from "./wallet.js";
export type { SodaxGateway, SodaxLimitOrderParams } from "./gateway.js";

function sodaxAsset(network: "mainnet" | "testnet", id: string): CatalogAsset {
  const asset = getCatalog(network).assets.find((a) => a.id === id);
  if (!asset || !asset.venues.includes(VENUE)) throw new VenueError(VENUE, "unsupported_asset", `${id} is not tradable on SODAX (${network})`);
  return asset;
}

/** SODAX address of a Hedera asset: the zero address for native HBAR, else the HTS token's long-zero address. */
export function sodaxTokenAddress(asset: CatalogAsset): string {
  if (asset.kind === "native") return ZERO_ADDRESS;
  const address = assetEvmAddress(asset, "mainnet");
  if (!address) throw new VenueError(VENUE, "unknown_asset", `${asset.id} has no mainnet token`);
  return address.toLowerCase();
}

/** Rescales a base-unit amount between decimal places (floor when reducing). */
export function rescale(amount: bigint, fromDecimals: number, toDecimals: number): bigint {
  if (toDecimals === fromDecimals) return amount;
  return toDecimals > fromDecimals ? amount * 10n ** BigInt(toDecimals - fromDecimals) : amount / 10n ** BigInt(fromDecimals - toDecimals);
}

/** AssetId-safe label for a token on another chain (QuoteSchema route entries are AssetIds: [A-Za-z0-9._-], max 32). */
export function remoteLabel(symbol: string, chain: string): string {
  return `${symbol}.${chain}`.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 32);
}

export function createSodaxAdapter(deps: VenueDeps): VenueAdapter {
  const clock = clockOf(deps);
  const gateway: SodaxGateway = deps.sodax ?? createSdkSodaxGateway(deps.env);
  /** idempotencyKey -> first submission (in flight or done). */
  const submitted = new Map<string, Promise<{ intentId: string }>>();

  const assertMainnet = (network: string): void => {
    if (network !== "mainnet") throw new VenueUnavailableError(VENUE, network as "testnet", "SODAX is mainnet only");
  };

  function makeQuote(request: QuoteRequest, fields: { assetOut?: string; amountOut: bigint; priceImpactBps?: number; route: string[]; details: Record<string, string | number | boolean | null> }): Quote {
    const slippage = request.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    return QuoteSchema.parse({
      venue: VENUE,
      action: request.action,
      assetIn: request.assetIn,
      ...(fields.assetOut ? { assetOut: fields.assetOut } : {}),
      amountIn: request.amountIn,
      amountOut: fields.amountOut.toString(),
      minAmountOut: applySlippage(fields.amountOut, slippage).toString(),
      priceImpactBps: fields.priceImpactBps ?? 0,
      route: fields.route,
      expiresAt: clock.now() + QUOTE_TTL_MS,
      details: { ...fields.details, executionKind: "asyncIntent", slippageBps: slippage },
    });
  }

  async function solverOut(srcChain: string, dstChain: string, srcToken: string, dstToken: string, amount: bigint): Promise<bigint> {
    try {
      return await gateway.getSwapQuote({ srcChain, dstChain, srcToken, dstToken, amount });
    } catch (error) {
      if (error instanceof VenueError) throw new NoRouteError(VENUE, srcToken, dstToken, error.message);
      throw error;
    }
  }

  async function quoteSwap(request: QuoteRequest): Promise<Quote> {
    const amountIn = BigInt(request.amountIn);
    const assetIn = sodaxAsset("mainnet", request.assetIn);
    const dstChain = paramString(request.params, "dstChain") ?? SODAX_HEDERA_CHAIN;
    let dstToken: string;
    let assetOutLabel: string;
    if (dstChain === SODAX_HEDERA_CHAIN) {
      if (!request.assetOut) throw new VenueError(VENUE, "bad_request", "assetOut is required");
      const assetOut = sodaxAsset("mainnet", request.assetOut);
      if (assetOut.id === assetIn.id) throw new VenueError(VENUE, "same_asset", "assetIn equals assetOut");
      dstToken = sodaxTokenAddress(assetOut);
      assetOutLabel = assetOut.id;
    } else {
      // Cross-network swap: the destination token lives on another chain and is addressed explicitly.
      const token = paramString(request.params, "dstToken");
      if (!token) throw new VenueError(VENUE, "bad_request", "cross-network swap needs params.dstToken");
      dstToken = token;
      assetOutLabel = request.assetOut ?? remoteLabel(paramString(request.params, "dstSymbol") ?? "TOKEN", dstChain);
    }
    const srcToken = sodaxTokenAddress(assetIn);
    const out = await solverOut(SODAX_HEDERA_CHAIN, dstChain, srcToken, dstToken, amountIn);
    if (out <= 0n) throw new NoRouteError(VENUE, request.assetIn, assetOutLabel, "solver returned zero");
    // Impact against a tiny reference quote. Solver and partner fees apply to both trades and cancel; quote noise between calls is
    // clamped at zero by priceImpactBps. A failed reference leaves impact at 0 and is flagged.
    const ref = referenceAmount(amountIn);
    let refOut = 0n;
    try {
      refOut = await solverOut(SODAX_HEDERA_CHAIN, dstChain, srcToken, dstToken, ref);
    } catch {
      refOut = 0n;
    }
    return makeQuote(request, {
      assetOut: assetOutLabel,
      amountOut: out,
      priceImpactBps: priceImpactBps(amountIn, out, ref, refOut),
      route: [request.assetIn, assetOutLabel],
      details: { srcChain: SODAX_HEDERA_CHAIN, dstChain, srcToken, dstToken, referenceOk: refOut > 0n },
    });
  }

  function quoteBridge(request: QuoteRequest, direction: "in" | "out"): Quote {
    const amountIn = BigInt(request.amountIn);
    const asset = sodaxAsset("mainnet", request.assetIn);
    const remoteChain = paramString(request.params, direction === "in" ? "srcChain" : "dstChain");
    const remoteToken = paramString(request.params, direction === "in" ? "srcToken" : "dstToken");
    if (!remoteChain || !remoteToken) throw new VenueError(VENUE, "bad_request", `bridge${direction === "in" ? "In" : "Out"} needs params.${direction === "in" ? "srcChain" : "dstChain"} and params.${direction === "in" ? "srcToken" : "dstToken"}`);
    if (remoteChain === SODAX_HEDERA_CHAIN) throw new VenueError(VENUE, "bad_request", "bridge needs a non-Hedera chain");
    const remoteSymbol = paramString(request.params, "remoteSymbol") ?? asset.symbol;
    const remoteDecimals = paramNumber(request.params, "remoteDecimals") ?? asset.decimals;
    // bridgeIn: amountIn is in the remote token's units, amountOut in the Hedera asset's; bridgeOut is the reverse. Bridge fee [verify] = 0.
    const amountOut = direction === "in" ? rescale(amountIn, remoteDecimals, asset.decimals) : rescale(amountIn, asset.decimals, remoteDecimals);
    return makeQuote(request, {
      assetOut: asset.id,
      amountOut,
      route: direction === "in" ? [remoteLabel(remoteSymbol, remoteChain), asset.id] : [asset.id, remoteLabel(remoteSymbol, remoteChain)],
      details: {
        srcChain: direction === "in" ? remoteChain : SODAX_HEDERA_CHAIN,
        dstChain: direction === "in" ? SODAX_HEDERA_CHAIN : remoteChain,
        srcToken: direction === "in" ? remoteToken : sodaxTokenAddress(asset),
        dstToken: direction === "in" ? sodaxTokenAddress(asset) : remoteToken,
        remoteDecimals,
        bridgeFeeVerified: false,
      },
    });
  }

  function quoteMoneyMarket(request: QuoteRequest): Quote {
    const amountIn = BigInt(request.amountIn);
    const asset = sodaxAsset("mainnet", request.assetIn);
    // supply -> receipt token, borrow -> debt, repay/withdraw -> the underlying: all 1:1 in underlying units at call time.
    return makeQuote(request, {
      assetOut: asset.id,
      amountOut: amountIn,
      route: [asset.id],
      details: { chain: SODAX_HEDERA_CHAIN, token: sodaxTokenAddress(asset), market: "sodax-money-market", rateVerified: false },
    });
  }

  return {
    id: VENUE,
    networks: ["mainnet"],
    actions: SODAX_ACTIONS,
    executionKind: "asyncIntent",

    async quote(request: QuoteRequest): Promise<Quote> {
      assertMainnet(request.network);
      if (!(SODAX_ACTIONS as readonly string[]).includes(request.action)) throw new VenueError(VENUE, "unsupported_action", `action ${request.action} is not supported`);
      if (BigInt(request.amountIn) <= 0n) throw new VenueError(VENUE, "bad_request", "amountIn must be positive");
      switch (request.action) {
        case "swap":
          return quoteSwap(request);
        case "bridgeIn":
          return quoteBridge(request, "in");
        case "bridgeOut":
          return quoteBridge(request, "out");
        default:
          return quoteMoneyMarket(request);
      }
    },

    async buildTx(request: BuildTxRequest): Promise<TxRequest> {
      const req = BuildTxRequestSchema.parse(request);
      assertMainnet(req.network);
      if (!gateway.buildRawTx) {
        throw new VenueError(VENUE, "async_intent_only", "SODAX is an asyncIntent venue: execute the step through intent.submit (no EVM calldata is produced here)");
      }
      return gateway.buildRawTx(req);
    },

    async exitRoute(leg, network): Promise<ExitRoute> {
      assertMainnet(network);
      const isMoneyMarket = MONEY_MARKET_ACTIONS.includes(leg.action);
      // Async: no on-chain adapter address exists. Swap legs unwind back to USDC through the solver; money-market legs withdraw the asset.
      const assets = leg.asset === "USDC" || isMoneyMarket ? [leg.asset] : [leg.asset, "USDC"];
      return ExitRouteSchema.parse({ venue: VENUE, assets, maxSlippageBps: DEFAULT_EXIT_SLIPPAGE_BPS });
    },

    intent: {
      async submit(request: BuildTxRequest): Promise<{ intentId: string }> {
        const req = BuildTxRequestSchema.parse(request);
        assertMainnet(req.network);
        if (!deps.env.LIVE_TX) throw new LiveTxDisabledError(VENUE, "SODAX intent submission");
        // Idempotent per executor step: a retried submit with the same key returns the first intent instead of creating another.
        const key = typeof req.params?.idempotencyKey === "string" ? req.params.idempotencyKey : undefined;
        if (key) {
          const known = submitted.get(key);
          if (known) return known;
          const pending = gateway.submit(req);
          submitted.set(key, pending);
          pending.catch(() => submitted.delete(key));
          return pending;
        }
        return gateway.submit(req);
      },
      status(intentId: string) {
        return gateway.status(intentId);
      },
      async cancel(intentId: string): Promise<void> {
        if (!deps.env.LIVE_TX) throw new LiveTxDisabledError(VENUE, "SODAX intent cancellation");
        if (!gateway.cancel) throw new VenueError(VENUE, "unsupported", "gateway cannot cancel intents");
        await gateway.cancel(intentId);
      },
    },
  };
}
/**
 * The gateway the registry builds when none is injected: wallet-bound (submits through the mainnet operator's key) only for network mainnet
 * with LIVE_TX=1 and HEDERA_MAINNET_OPERATOR_KEY set; read-only (quotes and status) otherwise. The adapter re-checks LIVE_TX on every submit.
 */
export function defaultSodaxGateway(env: Env, network: Network): SodaxGateway {
      if (network === "mainnet" && env.LIVE_TX) {
        const logger = createLogger("sodax");
        const wallet = hederaMainnetWalletFromEnv(env, { logger });
        if (wallet) return createSdkSodaxGateway(env, { walletProvider: wallet, isAssociated: mirrorAssociationCheck(env.HEDERA_MAINNET_MIRROR_URL), logger });
      }
      return createSdkSodaxGateway(env);
}
