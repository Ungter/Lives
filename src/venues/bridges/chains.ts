// Destination chains reachable from Hedera through LayerZero V2, CCIP and Axelar, with each protocol's identifier.
// Sources (read 2026-12-05): LayerZero metadata API https://metadata.layerzero-api.com/v1/metadata/deployments (EIDs), Chainlink CCIP directory
// (selectors, https://docs.chain.link/ccip/directory) and axelar-contract-deployments info/{mainnet,testnet}.json (chain names).
// CCIP `isChainSupported` was confirmed on the Hedera routers for every selector below (src/venues/bridges/README.md).
import type { Network } from "../../shared/schemas.js";
import type { BridgeChain } from "./types.js";

export const HEDERA_CHAIN_KEY = "hedera";

/** Hedera's own identifiers per protocol. */
export const HEDERA_IDS: Readonly<Record<Network, { evmChainId: number; lzEid: number; ccipSelector: string; axelarName: string }>> = {
  mainnet: { evmChainId: 295, lzEid: 30316, ccipSelector: "3229138320728879060", axelarName: "hedera" },
  testnet: { evmChainId: 296, lzEid: 40285, ccipSelector: "222782988166878823", axelarName: "hedera" },
};

const MAINNET_CHAINS: readonly BridgeChain[] = [
  { key: "ethereum", name: "Ethereum", evmChainId: 1, lzEid: 30101, ccipSelector: "5009297550715157269", axelarName: "Ethereum", rpcUrl: "https://ethereum-rpc.publicnode.com" },
  { key: "arbitrum", name: "Arbitrum One", evmChainId: 42161, lzEid: 30110, ccipSelector: "4949039107694359620", axelarName: "arbitrum", rpcUrl: "https://arbitrum-one-rpc.publicnode.com" },
  { key: "base", name: "Base", evmChainId: 8453, lzEid: 30184, ccipSelector: "15971525489660198786", axelarName: "base", rpcUrl: "https://base-rpc.publicnode.com" },
  { key: "optimism", name: "OP Mainnet", evmChainId: 10, lzEid: 30111, ccipSelector: "3734403246176062136", axelarName: "optimism", rpcUrl: "https://optimism-rpc.publicnode.com" },
  { key: "avalanche", name: "Avalanche C-Chain", evmChainId: 43114, lzEid: 30106, ccipSelector: "6433500567565415381", axelarName: "Avalanche", rpcUrl: "https://avalanche-c-chain-rpc.publicnode.com" },
  { key: "polygon", name: "Polygon PoS", evmChainId: 137, lzEid: 30109, ccipSelector: "4051577828743386545", axelarName: "Polygon", rpcUrl: "https://polygon-bor-rpc.publicnode.com" },
  { key: "bsc", name: "BNB Smart Chain", evmChainId: 56, lzEid: 30102, axelarName: "binance", rpcUrl: "https://bsc-rpc.publicnode.com" },
];

// Testnet keys name the matching test network of the mainnet chain (ethereum -> Sepolia).
const TESTNET_CHAINS: readonly BridgeChain[] = [
  { key: "ethereum", name: "Ethereum Sepolia", evmChainId: 11155111, lzEid: 40161, ccipSelector: "16015286601757825753", axelarName: "ethereum-sepolia", rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com" },
  { key: "optimism", name: "OP Sepolia", evmChainId: 11155420, lzEid: 40232, ccipSelector: "5224473277236331295", axelarName: "optimism-sepolia", rpcUrl: "https://optimism-sepolia-rpc.publicnode.com" },
  { key: "base", name: "Base Sepolia", evmChainId: 84532, lzEid: 40245, ccipSelector: "10344971235874465080", axelarName: "base-sepolia", rpcUrl: "https://base-sepolia-rpc.publicnode.com" },
  { key: "arbitrum", name: "Arbitrum Sepolia", evmChainId: 421614, lzEid: 40231, ccipSelector: "3478487238524512106", axelarName: "arbitrum-sepolia", rpcUrl: "https://arbitrum-sepolia-rpc.publicnode.com" },
  { key: "polygon", name: "Polygon Amoy", evmChainId: 80002, lzEid: 40267, ccipSelector: "16281711391670634445", axelarName: "polygon-sepolia", rpcUrl: "https://polygon-amoy-bor-rpc.publicnode.com" },
];

export function chainsFor(network: Network): readonly BridgeChain[] {
  return network === "mainnet" ? MAINNET_CHAINS : TESTNET_CHAINS;
}

export function findChain(network: Network, key: string): BridgeChain | undefined {
  const k = key.trim().toLowerCase();
  return chainsFor(network).find((c) => c.key === k || c.name.toLowerCase() === k || c.axelarName?.toLowerCase() === k);
}

export function chainByLzEid(network: Network, eid: number): BridgeChain | undefined {
  return chainsFor(network).find((c) => c.lzEid === eid);
}

export function chainByCcipSelector(network: Network, selector: string | bigint): BridgeChain | undefined {
  const s = selector.toString();
  return chainsFor(network).find((c) => c.ccipSelector === s);
}

export function chainByAxelarName(network: Network, name: string): BridgeChain | undefined {
  const n = name.toLowerCase();
  return chainsFor(network).find((c) => c.axelarName?.toLowerCase() === n);
}
