// How the executor reaches a TakeVault (PROPOSAL 6.7): which adapter contract serves each venue, how a venue's own router transaction
// becomes a `vault.execute` call, and how a leg's committed exit route becomes an `ExitRoute`. Pure except for the two optional readers.
import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import type { Env } from "../config/env.js";
import { hederaIdToEvmAddress, toEvmAddress, type HederaPublicClient } from "../lib/rpc.js";
import { KNOWN_ABI } from "../policy/abis.js";
import { v1RouterAbi, v2RouterAbi } from "../venues/saucerswap/abis.js";
import { STADER_MAINNET, staderAbi } from "../venues/stader/abi.js";
import { VenueIdSchema, type Leg, type Network, type Quote, type TxRequest, type VenueId } from "../shared/schemas.js";
import { bonzoPoolAbi } from "./abis.js";
import { createVaultClient, vaultAddressFor, type VaultTakeState } from "./client.js";
import {
  NATIVE,
  encodeBonzoBorrow,
  encodeBonzoDeposit,
  encodeBonzoRepay,
  encodeBonzoWithdraw,
  encodeExecute,
  encodeStaderClaim,
  encodeStaderStake,
  encodeStaderUnstake,
  encodeV1Swap,
  encodeV2Swap,
  packV1Path,
  pathEnds,
  type VaultExitRoute,
} from "./encode.js";

export interface VaultRouting {
  /** The TakeVault contract. */
  address: Address;
  /** The vault's Hedera ID when known: its balance changes count as the take's actual in and out. */
  accountId?: string;
  /** The adapter contract that serves each venue. A venue without one keeps running from the operator account. */
  adapters: Partial<Record<VenueId, Address>>;
  /** aToken of a Bonzo reserve (deposit and withdraw name it). */
  resolveAToken?: (asset: Address) => Promise<Address>;
  /** On-chain state of a take, read after an exit to tell a complete unwind from a partial one. */
  takeState?: (takeId: string) => Promise<VaultTakeState>;
}

export class VaultRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultRouteError";
  }
}

const MAX_EXIT_ROUTES = 8;
const lower = (a: string): string => a.toLowerCase();
const same = (a: string, b: string): boolean => lower(a) === lower(b);

/** `venue=address,venue=address` (addresses as 0x or Hedera IDs) from TAKE_VAULT_ADAPTERS_<NETWORK>. Throws on an unknown venue. */
export function parseVaultAdapters(raw: string | undefined): Partial<Record<VenueId, Address>> {
  const out: Partial<Record<VenueId, Address>> = {};
  for (const part of (raw ?? "").split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const [venueText, ref, ...rest] = entry.split("=").map((s) => s.trim());
    if (!venueText || !ref || rest.length > 0) throw new VaultRouteError(`bad TAKE_VAULT_ADAPTERS entry "${entry}" (expected venue=address)`);
    out[VenueIdSchema.parse(venueText)] = getAddress(toEvmAddress(ref));
  }
  return out;
}

export interface VaultRoutingOptions {
  rpc?: HederaPublicClient;
}

/** The routing for `network`, or undefined when no TAKE_VAULT_<NETWORK> is set (then nothing about execution changes). */
export function vaultRoutingFromEnv(env: Env, network: Network, options: VaultRoutingOptions = {}): VaultRouting | undefined {
  const address = vaultAddressFor(env, network);
  if (!address) return undefined;
  const ref = network === "testnet" ? env.TAKE_VAULT_TESTNET : env.TAKE_VAULT_MAINNET;
  const rawAdapters = network === "testnet" ? env.TAKE_VAULT_ADAPTERS_TESTNET : env.TAKE_VAULT_ADAPTERS_MAINNET;
  const routing: VaultRouting = { address, adapters: parseVaultAdapters(rawAdapters) };
  if (ref && /^\d+\.\d+\.\d+$/.test(ref)) routing.accountId = ref;
  const rpc = options.rpc;
  if (rpc) {
    const client = createVaultClient({ env, network, rpc, address });
    routing.takeState = async (takeId) => (await client.take(takeId)).state;
    const pool = network === "testnet" ? env.BONZO_LENDING_POOL_TESTNET : undefined;
    if (pool) {
      const poolAddress = getAddress(toEvmAddress(pool));
      routing.resolveAToken = async (asset) =>
        (await rpc.readContract({ address: poolAddress, abi: bonzoPoolAbi, functionName: "getReserveData", args: [asset] })).aTokenAddress as Address;
    }
  }
  return routing;
}

/** The vault adapter contracts as policy-relevant addresses (for the contract allowlist and the decoder). */
export function vaultContracts(routing: VaultRouting): Address[] {
  return [routing.address, ...Object.values(routing.adapters).filter((a): a is Address => a !== undefined)];
}

// ---------------------------------------------------------------------------------------------
// Venue transaction -> vault.execute
// ---------------------------------------------------------------------------------------------

export interface TranslateInput {
  routing: VaultRouting;
  venue: VenueId;
  takeId: string;
  /** The venue adapter's own transaction (router or pool call). Only decoded, never sent. */
  tx: TxRequest;
  quote?: Quote;
}

const bigint = (v: unknown): bigint => (typeof v === "bigint" ? v : BigInt(v as string | number));

function exitPrefix(path: readonly string[]): { tokenIn: Address; tokenOut: Address } {
  return { tokenIn: getAddress(path[0]!), tokenOut: getAddress(path[path.length - 1]!) };
}

function v1Data(tx: TxRequest): Hex {
  const decoded = decodeFunctionData({ abi: v1RouterAbi, data: tx.calldata as Hex }) as { functionName: string; args?: readonly unknown[] };
  const args = decoded.args ?? [];
  switch (decoded.functionName) {
    case "swapExactTokensForTokens": {
      const path = args[2] as readonly string[];
      return encodeV1Swap({ ...exitPrefix(path), amountIn: bigint(args[0]), minOut: bigint(args[1]), path: packV1Path(path), deadline: bigint(args[4]) });
    }
    case "swapExactETHForTokens": {
      const path = args[1] as readonly string[];
      return encodeV1Swap({ tokenIn: NATIVE, amountIn: BigInt(tx.value), tokenOut: exitPrefix(path).tokenOut, minOut: bigint(args[0]), path: packV1Path(path), deadline: bigint(args[3]) });
    }
    case "swapExactTokensForETH": {
      const path = args[2] as readonly string[];
      return encodeV1Swap({ tokenIn: exitPrefix(path).tokenIn, amountIn: bigint(args[0]), tokenOut: NATIVE, minOut: bigint(args[1]), path: packV1Path(path), deadline: bigint(args[4]) });
    }
    default:
      throw new VaultRouteError(`SaucerSwap V1 ${decoded.functionName} has no vault adapter call (fee-on-transfer swaps are not supported through the vault)`);
  }
}

function v2Data(tx: TxRequest): Hex {
  const decoded = decodeFunctionData({ abi: v2RouterAbi, data: tx.calldata as Hex }) as { functionName: string; args?: readonly unknown[] };
  if (decoded.functionName !== "exactInput") {
    throw new VaultRouteError(`SaucerSwap V2 ${decoded.functionName} has no vault adapter call (native legs: wrap to WHBAR first)`);
  }
  const p = (decoded.args ?? [])[0] as { path: Hex; amountIn: bigint; amountOutMinimum: bigint; deadline: bigint };
  const { tokenIn, tokenOut } = pathEnds(p.path);
  return encodeV2Swap({ tokenIn, amountIn: p.amountIn, tokenOut, minOut: p.amountOutMinimum, path: p.path, deadline: p.deadline });
}

function staderData(tx: TxRequest, quote: Quote | undefined): Hex {
  const hbarx = getAddress(hederaIdToEvmAddress(STADER_MAINNET.hbarxTokenId));
  const decoded = decodeFunctionData({ abi: staderAbi, data: tx.calldata as Hex }) as { functionName: string; args?: readonly unknown[] };
  switch (decoded.functionName) {
    case "stake": {
      if (!quote) throw new VaultRouteError("a vault stake needs the quote (its minAmountOut becomes the adapter's minOut)");
      const minOut = BigInt(quote.minAmountOut);
      if (minOut === 0n) throw new VaultRouteError("stake minOut must be positive");
      return encodeStaderStake(hbarx, BigInt(tx.value), minOut);
    }
    case "unStake":
      return encodeStaderUnstake(hbarx, bigint((decoded.args ?? [])[0]));
    case "withdraw":
      return encodeStaderClaim(bigint((decoded.args ?? [])[0]));
    default:
      throw new VaultRouteError(`Stader ${decoded.functionName} has no vault adapter call`);
  }
}

async function bonzoData(tx: TxRequest, routing: VaultRouting): Promise<Hex> {
  const decoded = decodeFunctionData({ abi: KNOWN_ABI, data: tx.calldata as Hex }) as { functionName: string; args?: readonly unknown[] };
  const args = decoded.args ?? [];
  const aTokenOf = async (asset: Address): Promise<Address> => {
    if (!routing.resolveAToken) throw new VaultRouteError("no aToken resolver: set BONZO_LENDING_POOL_TESTNET and an RPC to route Bonzo through the vault");
    return routing.resolveAToken(asset);
  };
  switch (`${decoded.functionName}/${args.length}`) {
    case "deposit/4": {
      const asset = getAddress(args[0] as string);
      return encodeBonzoDeposit(asset, bigint(args[1]), await aTokenOf(asset));
    }
    case "withdraw/3": {
      const asset = getAddress(args[0] as string);
      const amount = bigint(args[1]);
      if (amount === 2n ** 256n - 1n) throw new VaultRouteError("a vault withdraw needs an explicit amount (not max)");
      return encodeBonzoWithdraw(await aTokenOf(asset), amount, asset, amount);
    }
    case "borrow/5":
      return encodeBonzoBorrow(getAddress(args[0] as string), bigint(args[1]));
    case "repay/4":
      return encodeBonzoRepay(getAddress(args[0] as string), bigint(args[1]));
    default:
      throw new VaultRouteError(`Bonzo ${decoded.functionName} has no vault adapter call`);
  }
}

/** True when the venue's legs run through the vault. */
export const routesThroughVault = (routing: VaultRouting | undefined, venue: VenueId): routing is VaultRouting =>
  routing !== undefined && routing.adapters[venue] !== undefined;

/** The `vault.execute(takeId, adapter, data)` transaction that does what the venue's own transaction would have done from the vault. */
export async function translateToVault(input: TranslateInput): Promise<TxRequest> {
  const { routing, venue, takeId, tx, quote } = input;
  const adapter = routing.adapters[venue];
  if (!adapter) throw new VaultRouteError(`no vault adapter configured for ${venue}`);
  let data: Hex;
  switch (venue) {
    case "saucerswap_v1":
      data = v1Data(tx);
      break;
    case "saucerswap_v2":
      data = v2Data(tx);
      break;
    case "stader":
      data = staderData(tx, quote);
      break;
    case "bonzo":
      data = await bonzoData(tx, routing);
      break;
    default:
      throw new VaultRouteError(`${venue} has no vault adapter`);
  }
  // The vault spends its own funds: no native value travels with the call.
  return { target: routing.address, calldata: encodeExecute(takeId as Hex, adapter, data), value: "0" };
}

// ---------------------------------------------------------------------------------------------
// Committed exit routes
// ---------------------------------------------------------------------------------------------

/**
 * The routes committed at `openTake`: each leg's exit route with a packed path and a vault adapter for its venue. Routes the vault cannot
 * run (no path, no adapter for the venue, an instant-exit-less venue such as Stader) are skipped; identical routes collapse into one.
 */
export function exitRoutesForLegs(routing: VaultRouting, legs: readonly Pick<Leg, "exitRoute">[]): VaultExitRoute[] {
  const out: VaultExitRoute[] = [];
  for (const leg of legs) {
    const route = leg.exitRoute;
    if (!route?.path || route.venue === "stader") continue;
    const adapter = routing.adapters[route.venue];
    if (!adapter) continue;
    const path = route.path as Hex;
    pathEnds(path); // validates the length
    if (out.some((r) => same(r.adapter, adapter) && r.path === path)) continue;
    out.push({ adapter, path, maxSlippageBps: route.maxSlippageBps });
  }
  if (out.length > MAX_EXIT_ROUTES) throw new VaultRouteError(`${out.length} exit routes exceed the vault's limit of ${MAX_EXIT_ROUTES}`);
  return out;
}
