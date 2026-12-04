// Bonzo Lend (Aave v2 fork) VenueAdapter for the lending tools. The published Bonzo HAK plugin is a v3-era Tool (no BaseTool, so hooks
// would not run), hence the encoding lives here and the tools reuse VenueAdapter + ExecutorPort like every other venue.
// Pure encoding only: it never sends. Supply and repay need an ERC-20 allowance for the pool first (a separate approve step in the plan).
import { encodeFunctionData } from "viem";
import type { Env } from "../config/env.js";
import { hederaIdToEvmAddress, toEvmAddress } from "../lib/rpc.js";
import { KNOWN_ABI } from "../policy/abis.js";
import type { VenueAdapter } from "../shared/ports.js";
import type { Catalog, Network, Quote, TxRequest } from "../shared/schemas.js";

const VARIABLE_RATE = 2n;
const ACTIONS = ["supply", "withdraw", "borrow", "repay"] as const;

export interface BonzoAdapterDeps {
  env: Env;
  catalog: Catalog;
}

export function createBonzoAdapter(deps: BonzoAdapterDeps): VenueAdapter {
  const network: Network = "testnet";

  function poolAddress(): `0x${string}` {
    const ref = deps.env.BONZO_LENDING_POOL_TESTNET;
    if (!ref) throw new Error("BONZO_LENDING_POOL_TESTNET is not configured");
    return toEvmAddress(ref) as `0x${string}`;
  }

  /** Aave pools hold WHBAR, not native HBAR. */
  function assetAddress(asset: string): `0x${string}` {
    const key = asset.toUpperCase() === "HBAR" ? "WHBAR" : asset.toUpperCase();
    const found = deps.catalog.assets.find((a) => a.id.toUpperCase() === key);
    const evm = found?.evmAddresses[network];
    const hts = found?.tokenIds[network];
    if (evm) return evm as `0x${string}`;
    if (hts) return hederaIdToEvmAddress(hts) as `0x${string}`;
    throw new Error(`asset ${asset} has no token on ${network}`);
  }

  return {
    id: "bonzo",
    networks: [network],
    actions: ACTIONS,
    executionKind: "evm",

    async quote(request): Promise<Quote> {
      if (!(ACTIONS as readonly string[]).includes(request.action)) throw new Error(`bonzo does not support ${request.action}`);
      assetAddress(request.assetIn);
      // Lending is 1:1 in the supplied asset: no price impact, the floor equals the amount.
      return {
        venue: "bonzo",
        action: request.action,
        assetIn: request.assetIn,
        assetOut: request.assetIn,
        amountIn: request.amountIn,
        amountOut: request.amountIn,
        minAmountOut: request.amountIn,
        priceImpactBps: 0,
        route: [request.assetIn],
      };
    },

    async buildTx(request): Promise<TxRequest> {
      const asset = request.quote?.assetIn ?? (typeof request.params?.assetIn === "string" ? request.params.assetIn : undefined);
      const amountText = request.quote?.amountIn ?? (typeof request.params?.amountIn === "string" ? request.params.amountIn : undefined);
      if (!asset || !amountText) throw new Error("bonzo buildTx needs a quote or assetIn/amountIn");
      const token = assetAddress(asset);
      const amount = BigInt(amountText);
      const account = request.account as `0x${string}`;
      const args = {
        supply: () => encodeFunctionData({ abi: KNOWN_ABI, functionName: "deposit", args: [token, amount, account, 0] }),
        withdraw: () => encodeFunctionData({ abi: KNOWN_ABI, functionName: "withdraw", args: [token, amount, account] }),
        borrow: () => encodeFunctionData({ abi: KNOWN_ABI, functionName: "borrow", args: [token, amount, VARIABLE_RATE, 0, account] }),
        repay: () => encodeFunctionData({ abi: KNOWN_ABI, functionName: "repay", args: [token, amount, VARIABLE_RATE, account] }),
      } as const;
      const encode = args[request.action as keyof typeof args];
      if (!encode) throw new Error(`bonzo does not support ${request.action}`);
      return { target: poolAddress(), calldata: encode(), value: "0" };
    },

    async exitRoute(leg) {
      return { venue: "bonzo", assets: [leg.asset], maxSlippageBps: 0 };
    },
  };
}
