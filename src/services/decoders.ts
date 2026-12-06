// Calldata decoders for contracts outside the policy engine's built-in ABIs: Stader staking and the FlashExecutor (M11).
// Without a decoder the engine treats an unknown selector as needs_approval; with one, caps, assets and recipients are checked.
import { decodeFunctionData, parseAbi, type Hex } from "viem";
import { flashExecutorAbi } from "../flash/abis.js";
import { toEvmAddress } from "../lib/rpc.js";
import type { DecodedCall } from "../policy/abis.js";
import { positionManagerAbi } from "../venues/saucerswap/abis.js";
import { STADER_MAINNET } from "../venues/stader/abi.js";
import { bonzoAdapterAbi, saucerSwapV1AdapterAbi, staderAdapterAbi, takeVaultAbi } from "../vault/abis.js";
import { decodeAdapterPrefix, pathEnds } from "../vault/encode.js";
import { ruleModuleAbi } from "../rules/abis.js";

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

const takeVaultCallAbi = takeVaultAbi;
/** Adapter calls that reduce risk: repay, withdraw, unstake and claim (exempt from caps and approval, never from the allowlists). */
const RISK_REDUCING_ADAPTER_CALLS: ReadonlySet<string> = new Set(["repay", "withdraw", "unstake", "claim", "exit"]);
const ADAPTER_CALL_ABI = [...saucerSwapV1AdapterAbi, ...staderAdapterAbi, ...bonzoAdapterAbi];

/**
 * Rule module calls (S4): `poke()`, `arm()` and `reclaim()` on a per-take clone the service itself deployed. Clones are never on the contract
 * allowlist (a new address per take), so the decoder answers only for addresses in `modules` and marks the target verified. None of the
 * three moves funds out of the system: `poke` can only exit the module's own take, `reclaim` returns the module's HBAR to the vault.
 */
export function createRuleModuleDecoder(modules: ReadonlySet<string>): CalldataDecoder {
  return (target, calldata) => {
    if (!modules.has(target.toLowerCase())) return undefined;
    // A plain HBAR transfer to the module (empty calldata): the reserve its scheduled checks are paid from. It can leave the module only
    // through the network's schedule fees and `reclaim()` back to the vault; the engine prices the value as HBAR and applies the caps.
    if (calldata === "0x") {
      const fund = base("fundReserve", "0x" as Hex);
      fund.usesNativeValue = true;
      fund.targetVerified = true;
      return fund;
    }
    let decoded: { functionName: string };
    try {
      decoded = decodeFunctionData({ abi: ruleModuleAbi, data: calldata }) as typeof decoded;
    } catch {
      return undefined;
    }
    if (decoded.functionName !== "poke" && decoded.functionName !== "arm" && decoded.functionName !== "reclaim") return undefined;
    const call = base(decoded.functionName, calldata.slice(0, 10).toLowerCase() as Hex);
    call.riskReducing = decoded.functionName !== "arm";
    call.targetVerified = true;
    return call;
  };
}


/**
 * TakeVault calls (PROPOSAL 6.7). `execute` is decoded down to the adapter, the amount that leaves the vault and the tokens involved, so
 * the engine can price the spend, check the token and contract allowlists and (for swaps) the minOut; the adapter always returns its
 * output to the vault, so there is no recipient. `openTake` names the committed exit routes (adapters and tokens), `exit` reduces risk.
 * Owner-only admin calls (limits, adapters, withdraw, ...) stay undecoded: an agent that tries them needs approval.
 * `nativeToken` is the WHBAR address: native HBAR spent from the vault is priced as WHBAR (both 8 decimals).
 */
export function createTakeVaultDecoder(vault: string, nativeToken?: string): CalldataDecoder {
  const address = toEvmAddress(vault).toLowerCase();
  const native = nativeToken ? toEvmAddress(nativeToken).toLowerCase() : undefined;
  const zero = "0x0000000000000000000000000000000000000000";
  return (target, calldata) => {
    if (target.toLowerCase() !== address) return undefined;
    let decoded: { functionName: string; args?: readonly unknown[] };
    try {
      decoded = decodeFunctionData({ abi: takeVaultCallAbi, data: calldata }) as typeof decoded;
    } catch {
      return undefined;
    }
    const args = decoded.args ?? [];
    const call = base(decoded.functionName, calldata.slice(0, 10).toLowerCase() as Hex);
    switch (decoded.functionName) {
      case "execute": {
        const data = args[2] as Hex;
        const prefix = decodeAdapterPrefix(data);
        if (!prefix) return undefined;
        call.contracts.push(lower(args[1]));
        let inner: { functionName: string; args?: readonly unknown[] } | undefined;
        try {
          inner = decodeFunctionData({ abi: ADAPTER_CALL_ABI, data }) as typeof inner;
        } catch {
          return undefined; // an adapter call the engine does not know
        }
        if (!inner) return undefined;
        const fn = inner.functionName;
        const innerArgs = inner.args ?? [];
        call.riskReducing = RISK_REDUCING_ADAPTER_CALLS.has(fn);

        const tokenIn = lower(prefix.tokenIn);
        const tokenOut = lower(prefix.tokenOut);
        // Lending adapters name an aToken as one end; the allowlist is about the underlying asset, which is another argument.
        const lendingAsset: Record<string, number> = { deposit: 0, withdraw: 2, repay: 0, borrow: 2 };
        if (fn in lendingAsset) {
          call.tokens.push(lower(innerArgs[lendingAsset[fn]!]));
        } else {
          call.tokens.push(...[tokenIn, tokenOut].map((t) => (t === zero ? native : t)).filter((t): t is string => t !== undefined));
        }
        // Native HBAR spent from the vault is priced as WHBAR. Without a WHBAR address it cannot be priced: needs approval.
        const spendToken = tokenIn === zero ? native : tokenIn;
        if (prefix.amountIn > 0n) {
          if (!spendToken) return undefined;
          // An aToken spend (a Bonzo withdraw) is not priced; it reduces risk and is exempt from the caps.
          if (fn !== "withdraw") call.amountsIn.push({ token: spendToken, amount: prefix.amountIn });
        }
        if (fn === "swapExactIn") call.minOut = big(innerArgs[3]);
        return call;
      }
      case "openTake": {
        for (const route of args[1] as readonly Tuple[]) {
          call.contracts.push(lower(route.adapter));
          try {
            const { tokenIn, tokenOut } = pathEnds(route.path as Hex);
            call.tokens.push(lower(tokenIn), lower(tokenOut));
          } catch {
            return undefined;
          }
        }
        return call;
      }
      case "exit":
        call.riskReducing = true;
        return call;
      case "registerRule":
        // The module is NOT put on the contract allowlist: clones are created per take (a new address each time), and the vault itself
        // authorizes the code on-chain (`ruleTemplateApproved[extcodehash]`, set by the owner) and only lets the module call `exit`.
        return call;
      case "associate":
        call.tokens.push(lower(args[0]));
        return call;
      default:
        return undefined;
    }
  };
}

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
