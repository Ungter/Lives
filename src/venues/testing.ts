// Test doubles for the venue layer: an in-memory chain that answers the SaucerSwap V1 router, QuoterV2, V2 factory and Stader reads
// with constant-product math, and a counting wrapper. Used by the venue and planner tests; never touches the network.
import { decodeFunctionData, encodeFunctionResult, type Address, type Hex as ViemHex } from "viem";
import { parseEnv, type Env } from "../config/env.js";
import { hederaIdToEvmAddress } from "../lib/rpc.js";
import type { EvmAddress, Network } from "../shared/schemas.js";
import { VenueRevertError } from "./common.js";
import { quoterV2Abi, v1RouterAbi, v2FactoryAbi } from "./saucerswap/abis.js";
import { saucerSwapAddresses } from "./saucerswap/addresses.js";
import { decodeV2Path } from "./saucerswap/path.js";
import { STADER_MAINNET, staderAbi } from "./stader/abi.js";
import type { EvmReader } from "./types.js";

export interface FakePool {
  a: EvmAddress;
  b: EvmAddress;
  reserveA: bigint;
  reserveB: bigint;
  /** V2 fee tier (500/1500/3000/10000); ignored for V1 pools (always 0.30%). */
  fee?: number;
}

export interface FakeChainOptions {
  network: Network;
  env?: Env;
  v1Pools?: FakePool[];
  v2Pools?: FakePool[];
  /** V2 factory mintFee() in tinycent. */
  mintFeeTinycent?: bigint;
  stakePaused?: boolean;
}

export interface FakeChain {
  read: EvmReader;
  calls: number;
  readonly env: Env;
}

const same = (x: string, y: string): boolean => x.toLowerCase() === y.toLowerCase();

function cpOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeBps: bigint): bigint {
  const inWithFee = amountIn * (10_000n - feeBps);
  return (inWithFee * reserveOut) / (reserveIn * 10_000n + inWithFee);
}

function hop(pools: readonly FakePool[], from: string, to: string, feeFilter: number | undefined, amountIn: bigint, feeBpsOf: (p: FakePool) => bigint): bigint {
  const pool = pools.find((p) => ((same(p.a, from) && same(p.b, to)) || (same(p.a, to) && same(p.b, from))) && (feeFilter === undefined || p.fee === feeFilter));
  if (!pool) throw new VenueRevertError("CONTRACT_REVERT_EXECUTED (no pool)");
  const [rIn, rOut] = same(pool.a, from) ? [pool.reserveA, pool.reserveB] : [pool.reserveB, pool.reserveA];
  const out = cpOut(amountIn, rIn, rOut, feeBpsOf(pool));
  if (out <= 0n) throw new VenueRevertError("CONTRACT_REVERT_EXECUTED (insufficient output)");
  return out;
}

export function createFakeChain(options: FakeChainOptions): FakeChain {
  const env = options.env ?? parseEnv({});
  const addrs = saucerSwapAddresses(env, options.network);
  const staking = hederaIdToEvmAddress(STADER_MAINNET.stakingContractId);
  const v1Pools = options.v1Pools ?? [];
  const v2Pools = options.v2Pools ?? [];
  const chain: FakeChain = {
    calls: 0,
    env,
    read: async (to, data) => {
      chain.calls++;
      if (same(to, addrs.v1Router)) {
        const decoded = decodeFunctionData({ abi: v1RouterAbi, data: data as ViemHex });
        if (decoded.functionName !== "getAmountsOut") throw new Error(`fake chain: unsupported V1 call ${decoded.functionName}`);
        const [amountIn, path] = decoded.args;
        const amounts: bigint[] = [amountIn];
        for (let i = 0; i < path.length - 1; i++) amounts.push(hop(v1Pools, path[i]!, path[i + 1]!, undefined, amounts[i]!, () => 30n));
        return encodeFunctionResult({ abi: v1RouterAbi, functionName: "getAmountsOut", result: amounts });
      }
      if (same(to, addrs.quoterV2)) {
        const decoded = decodeFunctionData({ abi: quoterV2Abi, data: data as ViemHex });
        const [path, amountIn] = decoded.args;
        const { tokens, fees } = decodeV2Path(path);
        let amount = amountIn;
        for (let i = 0; i < tokens.length - 1; i++) amount = hop(v2Pools, tokens[i]!, tokens[i + 1]!, fees[i], amount, (p) => BigInt((p.fee ?? 3000) / 100));
        return encodeFunctionResult({
          abi: quoterV2Abi,
          functionName: "quoteExactInput",
          result: [amount, tokens.slice(1).map(() => 0n), tokens.slice(1).map(() => 0), 150_000n],
        });
      }
      if (same(to, addrs.v2Factory)) {
        return encodeFunctionResult({ abi: v2FactoryAbi, functionName: "mintFee", result: options.mintFeeTinycent ?? 0n });
      }
      if (same(to, staking)) {
        const decoded = decodeFunctionData({ abi: staderAbi, data: data as ViemHex });
        const fn = decoded.functionName;
        if (fn === "isStakePaused" || fn === "isUnstakePaused") return encodeFunctionResult({ abi: staderAbi, functionName: fn, result: options.stakePaused ?? false });
      }
      throw new Error(`fake chain: unexpected call to ${to}`);
    },
  };
  return chain;
}

/** Pool helper: price expressed as the amount of `b` units per 1 unit of `a` is implied by the reserves. */
export function pool(a: EvmAddress, b: EvmAddress, reserveA: bigint, reserveB: bigint, fee?: number): FakePool {
  return { a, b, reserveA, reserveB, ...(fee === undefined ? {} : { fee }) };
}

export const asAddress = (id: string): Address => hederaIdToEvmAddress(id) as Address;
