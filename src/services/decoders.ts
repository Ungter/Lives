// Calldata decoders for contracts outside the policy engine's built-in ABIs: Stader staking and the FlashExecutor (M11).
// Without a decoder the engine treats an unknown selector as needs_approval; with one, caps, assets and recipients are checked.
import { decodeFunctionData, parseAbi, type Hex } from "viem";
import { flashExecutorAbi } from "../flash/abis.js";
import { toEvmAddress } from "../lib/rpc.js";
import type { DecodedCall } from "../policy/abis.js";
import { positionManagerAbi } from "../venues/saucerswap/abis.js";
import { STADER_MAINNET } from "../venues/stader/abi.js";

export type CalldataDecoder = (target: string, calldata: `0x${string}`) => DecodedCall | undefined;

const lower = (v: unknown): string => String(v).toLowerCase();
const big = (v: unknown): bigint => (typeof v === "bigint" ? v : BigInt(v as string | number));

function base(functionName: string, selector: Hex): DecodedCall {
  return { functionName, selector, tokens: [], amountsIn: [], recipients: [], contracts: [], usesNativeValue: false, riskReducing: false, isApproval: false };
}

const staderAbi = parseAbi(["function stake() payable", "function unStake(uint256 amount)", "function withdraw(uint256 index)"]);

/** Stader HBARX: `stake()` spends the tx's native value; `unStake` and `withdraw` reduce risk. Matches the staking and undelegation contracts only. */
export function createStaderDecoder(
  contracts: readonly string[] = [STADER_MAINNET.stakingContractId, STADER_MAINNET.undelegationContractId],
  hbarxToken: string = STADER_MAINNET.hbarxTokenId,
): CalldataDecoder {
  const targets = new Set(contracts.map((c) => toEvmAddress(c).toLowerCase()));
  const hbarx = toEvmAddress(hbarxToken).toLowerCase();
  return (target, calldata) => {
    if (!targets.has(target.toLowerCase())) return undefined;
    let decoded: { functionName: string; args?: readonly unknown[] };
    try {
      decoded = decodeFunctionData({ abi: staderAbi, data: calldata }) as typeof decoded;
    } catch {
      return undefined;
    }
    const call = base(decoded.functionName, calldata.slice(0, 10).toLowerCase() as Hex);
    switch (decoded.functionName) {
      case "stake":
        call.usesNativeValue = true;
        return call;
      case "unStake":
        call.riskReducing = true;
        call.tokens.push(hbarx);
        return call;
      case "withdraw":
        call.riskReducing = true;
        return call;
      default:
        return undefined;
    }
  };
}

/** SaucerSwap V2 NonfungiblePositionManager: `multicall([mint, refundETH])` as built by the V2 adapter (LP entry), or a bare `mint`. */
export function createSaucerSwapPositionDecoder(positionManager: string): CalldataDecoder {
  const address = toEvmAddress(positionManager).toLowerCase();
  const decodeOne = (calldata: Hex): DecodedCall | undefined => {
    let decoded: { functionName: string; args?: readonly unknown[] };
    try {
      decoded = decodeFunctionData({ abi: positionManagerAbi, data: calldata }) as typeof decoded;
    } catch {
      return undefined;
    }
    const call = base(decoded.functionName, calldata.slice(0, 10).toLowerCase() as Hex);
    if (decoded.functionName === "refundETH") return call;
    if (decoded.functionName === "mint") {
      const p = decoded.args?.[0] as Tuple;
      call.tokens.push(lower(p.token0), lower(p.token1));
      call.amountsIn.push({ token: lower(p.token0), amount: big(p.amount0Desired) }, { token: lower(p.token1), amount: big(p.amount1Desired) });
      call.recipients.push(lower(p.recipient));
      call.usesNativeValue = true; // the HBAR-denominated mint fee (and an HBAR side) travel as msg.value
      return call;
    }
    if (decoded.functionName === "multicall") {
      const merged = base("multicall", call.selector);
      for (const inner of decoded.args?.[0] as Hex[]) {
        const sub = decodeOne(inner);
        if (!sub || sub.functionName === "multicall") return undefined;
        merged.tokens.push(...sub.tokens);
        merged.amountsIn.push(...sub.amountsIn);
        merged.recipients.push(...sub.recipients);
        merged.contracts.push(...sub.contracts);
        merged.usesNativeValue ||= sub.usesNativeValue;
      }
      return merged;
    }
    return undefined;
  };
  return (target, calldata) => (target.toLowerCase() === address ? decodeOne(calldata) : undefined);
}

type Tuple = Record<string, unknown>;

/**
 * FlashExecutor strategies. `leverageLoop` takes the operator's seed (the flash-borrowed rest is repaid inside the tx); `deleverage` and
 * `liquidate` only reduce risk or earn; `collateralSwap` moves collateral between reserves. Admin calls (setup, setOperator, sweep, ...)
 * stay undecoded, so they need approval.
 */
export function createFlashExecutorDecoder(executor: string): CalldataDecoder {
  const address = toEvmAddress(executor).toLowerCase();
  return (target, calldata) => {
    if (target.toLowerCase() !== address) return undefined;
    let decoded: { functionName: string; args?: readonly unknown[] };
    try {
      decoded = decodeFunctionData({ abi: flashExecutorAbi, data: calldata }) as typeof decoded;
    } catch {
      return undefined;
    }
    const p = (decoded.args?.[0] ?? {}) as Tuple;
    const call = base(decoded.functionName, calldata.slice(0, 10).toLowerCase() as Hex);
    switch (decoded.functionName) {
      case "leverageLoop":
        call.tokens.push(lower(p.collateral), lower(p.debt));
        call.amountsIn.push({ token: lower(p.collateral), amount: big(p.seed) });
        return call;
      case "deleverage":
        call.riskReducing = true;
        call.tokens.push(lower(p.collateral), lower(p.debt));
        return call;
      case "collateralSwap":
        call.tokens.push(lower(p.oldCollateral), lower(p.newCollateral));
        return call;
      case "liquidate":
        call.tokens.push(lower(p.collateral), lower(p.debt));
        return call;
      default:
        return undefined;
    }
  };
}
