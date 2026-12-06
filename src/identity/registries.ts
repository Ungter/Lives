// ERC-8004 registry deployments (PROPOSAL 6.14). Official singletons curated by the 8004 team:
//   https://github.com/erc-8004/erc-8004-contracts  (README "Hedera Testnet")
// Hedera testnet (chain 296), UUPS proxies, verified read-only against the mirror node on the day this module was written
// (GET /api/v1/contracts/{evm address}; both exist, not deleted):
//   IdentityRegistry   0x8004A818BFB912233c491871b3d84c89A494BD9e = contract 0.0.7919997
//   ReputationRegistry 0x8004B663056A597Dffe9eCcC1965A193B7388713 = contract 0.0.7919998 (initialised with the IdentityRegistry above)
// Hedera mainnet: no deployment (checked 2026-12-06: not in the 8004 team's list, and 0x8004A169… / 0x8004BAa1… / the testnet addresses
// hold no code on mainnet), so `capabilities.erc8004` stays false and nothing resolves there; the identity service falls back to an HCS
// UAID (service.ts uaidInput) anchored by the signed IDENTITY record, and reputation is the REPUTATION envelopes on HCS.
// Because official deployments exist, the reference contracts are NOT vendored into contracts/ (nothing to deploy).
import { getAddress, type Address } from "viem";
import type { Env } from "../config/env.js";
import { chainIdFor, networkInfo } from "../config/networks.js";
import { toEvmAddress } from "../lib/rpc.js";
import type { Network } from "../shared/schemas.js";

export const ERC8004_HEDERA_TESTNET = {
  identity: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  reputation: "0x8004B663056A597Dffe9eCcC1965A193B7388713",
  identityContractId: "0.0.7919997",
  reputationContractId: "0.0.7919998",
  source: "https://github.com/erc-8004/erc-8004-contracts",
} as const;

export interface Erc8004Registries {
  network: Network;
  chainId: number;
  identity: Address;
  reputation: Address;
  /** `{namespace}:{chainId}:{identityRegistry}` as the spec defines `agentRegistry`. */
  agentRegistry: string;
  /** "env" when ERC8004_*_REGISTRY_TESTNET overrides the official address. */
  source: "official" | "env";
}

export const agentRegistryId = (chainId: number, identity: string): string => `eip155:${chainId}:${getAddress(identity)}`;

/** Compact reference used where one string must name an agent (SKEPTIC_IDENTITY, fade rows): `<chainId>:<identityRegistry>:<agentId>`. */
export const agentRef = (chainId: number, identity: string, agentId: string | number | bigint): string => `${chainId}:${getAddress(identity)}:${agentId}`;

/** The registries for a network, or undefined where none is verified (mainnet) or the capability is off. */
export function registriesFor(env: Env, network: Network = env.NETWORK): Erc8004Registries | undefined {
  if (!networkInfo(network).capabilities.erc8004 || network !== "testnet") return undefined;
  const overridden = env.ERC8004_IDENTITY_REGISTRY_TESTNET !== undefined || env.ERC8004_REPUTATION_REGISTRY_TESTNET !== undefined;
  const identity = getAddress(env.ERC8004_IDENTITY_REGISTRY_TESTNET ? toEvmAddress(env.ERC8004_IDENTITY_REGISTRY_TESTNET) : ERC8004_HEDERA_TESTNET.identity);
  const reputation = getAddress(env.ERC8004_REPUTATION_REGISTRY_TESTNET ? toEvmAddress(env.ERC8004_REPUTATION_REGISTRY_TESTNET) : ERC8004_HEDERA_TESTNET.reputation);
  const chainId = chainIdFor(network);
  return { network, chainId, identity, reputation, agentRegistry: agentRegistryId(chainId, identity), source: overridden ? "env" : "official" };
}
