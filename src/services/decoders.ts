// Calldata decoders for contracts outside the policy engine's built-in ABIs: Stader staking and the FlashExecutor (M11).
// Without a decoder the engine treats an unknown selector as needs_approval; with one, caps, assets and recipients are checked.
import { decodeFunctionData, parseAbi, type Hex } from "viem";
import { flashExecutorAbi } from "../flash/abis.js";
import { toEvmAddress } from "../lib/rpc.js";
import type { DecodedCall } from "../policy/abis.js";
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
