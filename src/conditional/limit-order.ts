// SODAX limit orders for conditional takes: "buy ASSET when ASSET/USD < level" expressed natively as a swap intent with deadline = 0
// (the solver fills at minOutputAmount or better until the owner cancels). Built and quoted through the SODAX venue adapter.
// Submission is dry-run unless LIVE_TX=1 and a wallet-bound gateway is injected; the default gateway has no wallet and refuses.
import { hashJson } from "../lib/hash.js";
import type { IntentStatus, VenueAdapter } from "../shared/ports.js";
import { BuildTxRequestSchema, type BuildTxRequest, type Catalog, type EvmAddress, type Quote } from "../shared/schemas.js";
import { LIMIT_ORDER_PARAM } from "../venues/sodax/gateway.js";
import { baseOfPair, type TriggerSpec } from "./spec.js";

export const DRY_RUN_INTENT_PREFIX = "dryrun:";
/** Placeholder sender for dry-run requests when no operator account is configured. */
export const DRY_RUN_ACCOUNT = "0x0000000000000000000000000000000000000001" as EvmAddress;

export interface BuiltLimitOrder {
  request: BuildTxRequest;
  quote: Quote;
  /** Funding-asset base units spent. */
  amountIn: bigint;
  /** Output floor at the limit price, in the bought asset's base units. */
  minAmountOut: bigint;
}

export interface LimitOrderPort {
  build(input: { takeId: string; spec: TriggerSpec; amountUsd: number }): Promise<BuiltLimitOrder>;
  /** Dry-run (no LIVE_TX) records a synthetic intent id and sends nothing. */
  submit(takeId: string, order: BuiltLimitOrder): Promise<{ intentId: string; dryRun: boolean }>;
  status(intentId: string): Promise<IntentStatus>;
  cancel(intentId: string): Promise<void>;
}

export interface SodaxLimitOrderOptions {
  adapter: VenueAdapter;
  catalog: Catalog;
  liveTx: boolean;
  account?: EvmAddress;
  fundingAsset?: string;
  slippageBps?: number;
}

/** minOut = amountInUnits / level, rescaled from the funding asset's decimals (valued at 1 USD) to the bought asset's. */
export function limitMinAmountOut(amountUsd: number, level: number, fundingDecimals: number, assetDecimals: number): { amountIn: bigint; minOut: bigint } {
  const cents = BigInt(Math.round(amountUsd * 1e6)); // micro-USD
  const amountIn = (cents * 10n ** BigInt(fundingDecimals)) / 10n ** 6n;
  const levelScaled = BigInt(Math.round(level * 1e12)); // level in 1e-12 USD
  const minOut = (cents * 10n ** BigInt(assetDecimals) * 10n ** 6n) / levelScaled;
  return { amountIn, minOut };
}

export function createSodaxLimitOrders(options: SodaxLimitOrderOptions): LimitOrderPort {
  const { adapter, catalog } = options;
  const fundingId = options.fundingAsset ?? "USDC";
  const need = (id: string) => {
    const a = catalog.assets.find((x) => x.id === id);
    if (!a) throw new Error(`asset ${id} is not in the ${catalog.network} catalog`);
    return a;
  };
  return {
    async build({ takeId, spec, amountUsd }) {
      const asset = need(baseOfPair(spec.pair));
      const funding = need(fundingId);
      const { amountIn, minOut } = limitMinAmountOut(amountUsd, spec.level, funding.decimals, asset.decimals);
      if (amountIn <= 0n || minOut <= 0n) throw new Error("limit order amount rounds to zero");
      const quote = await adapter.quote({
        network: "mainnet",
        action: "swap",
        assetIn: funding.id,
        assetOut: asset.id,
        amountIn: amountIn.toString(),
        slippageBps: options.slippageBps ?? 0,
      });
      const request = BuildTxRequestSchema.parse({
        network: "mainnet",
        action: "swap",
        account: options.account ?? DRY_RUN_ACCOUNT,
        quote,
        params: {
          [LIMIT_ORDER_PARAM]: true,
          deadline: "0",
          minOutputAmount: minOut.toString(),
          allowPartialFill: false,
          limitLevel: spec.level,
          idempotencyKey: `limit:${takeId}`,
        },
      });
      return { request, quote, amountIn, minAmountOut: minOut };
    },
    async submit(takeId, order) {
      if (!options.liveTx || !adapter.intent) {
        return { intentId: `${DRY_RUN_INTENT_PREFIX}${hashJson({ takeId, request: order.request.params })}`, dryRun: true };
      }
      const { intentId } = await adapter.intent.submit(order.request);
      return { intentId, dryRun: false };
    },
    async status(intentId) {
      if (intentId.startsWith(DRY_RUN_INTENT_PREFIX)) return { state: "pending", detail: "dry-run limit order: never submitted" };
      if (!adapter.intent) return { state: "pending", detail: "venue has no intent status" };
      return adapter.intent.status(intentId);
    },
    async cancel(intentId) {
      if (intentId.startsWith(DRY_RUN_INTENT_PREFIX)) return;
      if (!adapter.intent?.cancel) throw new Error("SODAX adapter cannot cancel intents");
      await adapter.intent.cancel(intentId);
    },
  };
}
