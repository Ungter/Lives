// viem clients per network plus Hedera ID <-> EVM address and HBAR unit helpers (PROPOSAL section 10).
// Units: JSON-RPC `value` is 18-decimals (weibar); in-contract balances and msg.value are tinybars (8 dp);
// WHBAR is 8 dp. TxRequest.value in this repo is always TINYBARS.
import { createPublicClient, defineChain, getAddress, http, type PublicClient } from "viem";
import { hedera, hederaTestnet } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import type { Env } from "../config/env.js";
import { resolveNetwork } from "../config/networks.js";
import type { EvmAddress, HederaId, Network } from "../shared/schemas.js";

export const HBAR_DECIMALS = 8;
export const WHBAR_DECIMALS = 8;
export const WEIBAR_DECIMALS = 18;
/** 1 tinybar = 10^10 weibar. */
export const WEI_PER_TINYBAR = 10_000_000_000n;
export const TINYBAR_PER_HBAR = 100_000_000n;

export function tinybarToWeibar(tinybar: bigint): bigint {
  return tinybar * WEI_PER_TINYBAR;
}

/** Throws when the weibar amount is not a whole number of tinybars (the relay would drop the remainder). */
export function weibarToTinybar(weibar: bigint, opts: { exact?: boolean } = { exact: true }): bigint {
  if (opts.exact !== false && weibar % WEI_PER_TINYBAR !== 0n) {
    throw new RangeError("weibar amount is not a whole number of tinybars");
  }
  return weibar / WEI_PER_TINYBAR;
}

/** Parses a decimal string ("1.5") into base units with `decimals` places. Rejects extra precision. */
export function parseUnitsString(value: string, decimals: number): bigint {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) throw new SyntaxError(`invalid decimal amount: ${value}`);
  const [, sign, whole, frac = ""] = match;
  if (frac.length > decimals) throw new RangeError(`more than ${decimals} decimal places: ${value}`);
  const units = BigInt(whole! + frac.padEnd(decimals, "0"));
  return sign === "-" ? -units : units;
}

export function formatUnitsString(units: bigint, decimals: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

export const hbarToTinybar = (hbar: string): bigint => parseUnitsString(hbar, HBAR_DECIMALS);
export const tinybarToHbar = (tinybar: bigint): string => formatUnitsString(tinybar, HBAR_DECIMALS);
/** WHBAR has 8 decimals, same scale as tinybars. */
export const parseWhbar = (whbar: string): bigint => parseUnitsString(whbar, WHBAR_DECIMALS);
export const formatWhbar = (units: bigint): string => formatUnitsString(units, WHBAR_DECIMALS);

// --- Hedera ID <-> EVM address -------------------------------------------------

const ID_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/** Long-zero (HIP-583) address: shard (4 bytes) | realm (8 bytes) | num (8 bytes). */
export function hederaIdToEvmAddress(id: HederaId): EvmAddress {
  const m = ID_RE.exec(id);
  if (!m) throw new SyntaxError(`invalid Hedera ID: ${id}`);
  const shard = BigInt(m[1]!);
  const realm = BigInt(m[2]!);
  const num = BigInt(m[3]!);
  if (shard >= 2n ** 32n || realm >= 2n ** 64n || num >= 2n ** 64n) throw new RangeError(`Hedera ID out of range: ${id}`);
  const hex = shard.toString(16).padStart(8, "0") + realm.toString(16).padStart(16, "0") + num.toString(16).padStart(16, "0");
  return getAddress(`0x${hex}`);
}

/** True for shard 0, realm 0 long-zero addresses (the form contracts and HTS tokens have). */
export function isLongZeroAddress(address: string): boolean {
  return /^0x0{24}[0-9a-fA-F]{16}$/.test(address);
}

/**
 * Inverse of hederaIdToEvmAddress for long-zero addresses (shard and realm 0 in practice).
 * Aliased accounts (ECDSA-derived addresses) cannot be converted offline: resolve them through the mirror node.
 */
export function evmAddressToHederaId(address: string): HederaId {
  const hex = address.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{40}$/.test(hex)) throw new SyntaxError(`invalid EVM address: ${address}`);
  const shard = BigInt(`0x${hex.slice(0, 8)}`);
  const realm = BigInt(`0x${hex.slice(8, 24)}`);
  const num = BigInt(`0x${hex.slice(24)}`);
  if (shard !== 0n || realm !== 0n) throw new RangeError(`not a long-zero address (resolve via mirror node): ${address}`);
  return `${shard}.${realm}.${num}`;
}

/** Accepts a 0x address or a Hedera ID and returns the EVM address (long-zero for IDs). */
export function toEvmAddress(ref: string): EvmAddress {
  return ref.startsWith("0x") ? getAddress(ref) : hederaIdToEvmAddress(ref);
}

/** EVM address derived from an ECDSA private key (the alias of a key-derived Hedera account). */
export function evmAddressFromPrivateKey(privateKeyHex: string): EvmAddress {
  const hex = privateKeyHex.replace(/^0x/i, "");
  return privateKeyToAccount(`0x${hex}`).address;
}

// --- clients -------------------------------------------------------------------

export type HederaPublicClient = PublicClient;

/** Public (read-only) JSON-RPC client for the network. Uses env URLs (Hashio by default). */
export function createRpcClient(env: Env, network: Network = env.NETWORK): HederaPublicClient {
  const resolved = resolveNetwork(env, network);
  const base = network === "mainnet" ? hedera : hederaTestnet;
  const chain = defineChain({ ...base, rpcUrls: { default: { http: [resolved.rpcUrl] } } });
  return createPublicClient({ chain, transport: http(resolved.rpcUrl, { timeout: 20_000, retryCount: 2 }) });
}
