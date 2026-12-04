// Contract allowlist derived from the environment (testnet addresses of handoff.md / env.example).
// Mainnet router and staking addresses are not in the env schema: pass them through `extra` when wiring the engine.
import type { Env } from "../config/env.js";
import { toEvmAddress } from "../lib/rpc.js";
import type { Network } from "../shared/schemas.js";

/** Lowercase EVM addresses of the venue contracts and tokens configured for `network`, plus `extra` (IDs or addresses). */
export function allowedContractsFromEnv(env: Env, network: Network, extra: readonly string[] = []): string[] {
  const refs: (string | undefined)[] =
    network === "testnet"
      ? [
          env.SAUCERSWAP_V1_ROUTER_TESTNET,
          env.SAUCERSWAP_V2_SWAP_ROUTER_TESTNET,
          env.SAUCERSWAP_V2_QUOTER_TESTNET,
          env.WHBAR_TOKEN_TESTNET,
          env.SAUCE_TOKEN_TESTNET,
          env.USDC_TOKEN_TESTNET,
          env.BONZO_LENDING_POOL_TESTNET,
          env.BONZO_ADDRESSES_PROVIDER_TESTNET,
          env.BONZO_DATA_PROVIDER_TESTNET,
        ]
      : [env.USDC_TOKEN_MAINNET];
  const out = new Set<string>();
  for (const ref of [...refs, ...extra]) {
    if (!ref) continue;
    out.add(toEvmAddress(ref).toLowerCase());
  }
  return [...out];
}
