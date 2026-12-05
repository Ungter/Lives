// Calldata encoders for every TakeVault and adapter call (PROPOSAL 6.7). Pure: nothing here sends. `NATIVE` (the zero address) is native
// HBAR in tinybars on both sides of an adapter call. Every adapter function starts with (tokenIn, amountIn, tokenOut), which the vault
// reads from the calldata to enforce its limits and balance checks.
import { concatHex, encodeFunctionData, getAddress, isAddress, size, slice, zeroAddress, type Address, type Hex } from "viem";
import type { ExitSource } from "../shared/schemas.js";
import {
  adapterExitAbi,
  bonzoAdapterAbi,
  saucerSwapV1AdapterAbi,
  saucerSwapV2AdapterAbi,
  staderAdapterAbi,
  takeVaultAbi,
} from "./abis.js";

export const NATIVE: Address = zeroAddress;

/** Mirrors `ExitRoute { adapter, path, maxSlippageBps }`. */
export interface VaultExitRoute {
  adapter: Address;
  /** Packed path: the first 20 bytes are the token sold, the last 20 bytes the token received. */
  path: Hex;
  maxSlippageBps: number;
}

/** `exit(takeId, reason)` codes recorded in the `TakeExited` event. */
export const VAULT_EXIT_REASON = { manual: 0, agent: 1, owner: 2, rule: 3 } as const;

export function vaultExitReason(source: ExitSource | "manual"): number {
  return VAULT_EXIT_REASON[source];
}

const hex = (v: string): Hex => v as Hex;
const addr = (v: string): Address => getAddress(v);

/** The tokens at both ends of a packed route (V1 packed addresses and V3-style token|fee|token paths share this layout). */
export function pathEnds(path: Hex): { tokenIn: Address; tokenOut: Address } {
  const bytes = size(path);
  if (bytes < 40) throw new RangeError(`a route path needs at least two tokens, got ${bytes} bytes`);
  return { tokenIn: addr(slice(path, 0, 20)), tokenOut: addr(slice(path, bytes - 20, bytes)) };
}

/** Packed V1 path from token addresses (lowercase concatenation, no padding). */
export function packV1Path(tokens: readonly string[]): Hex {
  if (tokens.length < 2) throw new RangeError("a path needs at least two tokens");
  return concatHex(tokens.map((t) => hex(addr(t).toLowerCase())));
}

// ---------------------------------------------------------------------------------------------
// TakeVault
// ---------------------------------------------------------------------------------------------

export const encodeSetOperator = (operator: string): Hex => encodeFunctionData({ abi: takeVaultAbi, functionName: "setOperator", args: [addr(operator)] });
export const encodeRevokeOperator = (): Hex => encodeFunctionData({ abi: takeVaultAbi, functionName: "revokeOperator" });
export const encodeSetLimits = (token: string, perTx: bigint, perDay: bigint): Hex =>
  encodeFunctionData({ abi: takeVaultAbi, functionName: "setLimits", args: [addr(token), perTx, perDay] });
export const encodeSetAdapter = (adapter: string, allowed: boolean): Hex =>
  encodeFunctionData({ abi: takeVaultAbi, functionName: "setAdapter", args: [addr(adapter), allowed] });
export const encodeApproveRuleTemplate = (codehash: Hex, allowed: boolean): Hex =>
  encodeFunctionData({ abi: takeVaultAbi, functionName: "approveRuleTemplate", args: [codehash, allowed] });
export const encodeSetFeed = (token: string, feed: string, maxStalenessSec: number): Hex =>
  encodeFunctionData({ abi: takeVaultAbi, functionName: "setFeed", args: [addr(token), addr(feed), maxStalenessSec] });
export const encodeSetPaused = (paused: boolean): Hex => encodeFunctionData({ abi: takeVaultAbi, functionName: "setPaused", args: [paused] });
export const encodeWithdraw = (token: string, amount: bigint): Hex => encodeFunctionData({ abi: takeVaultAbi, functionName: "withdraw", args: [addr(token), amount] });
export const encodeApproveBorrowDelegation = (debtToken: string, adapter: string, amount: bigint): Hex =>
  encodeFunctionData({ abi: takeVaultAbi, functionName: "approveBorrowDelegation", args: [addr(debtToken), addr(adapter), amount] });
export const encodeTransferOwnership = (newOwner: string): Hex => encodeFunctionData({ abi: takeVaultAbi, functionName: "transferOwnership", args: [addr(newOwner)] });
export const encodeAcceptOwnership = (): Hex => encodeFunctionData({ abi: takeVaultAbi, functionName: "acceptOwnership" });
export const encodeAssociate = (token: string): Hex => encodeFunctionData({ abi: takeVaultAbi, functionName: "associate", args: [addr(token)] });

export function encodeOpenTake(takeId: Hex, exits: readonly VaultExitRoute[]): Hex {
  return encodeFunctionData({
    abi: takeVaultAbi,
    functionName: "openTake",
    args: [takeId, exits.map((e) => ({ adapter: addr(e.adapter), path: e.path, maxSlippageBps: e.maxSlippageBps }))],
  });
}

export const encodeExecute = (takeId: Hex, adapter: string, data: Hex): Hex =>
  encodeFunctionData({ abi: takeVaultAbi, functionName: "execute", args: [takeId, addr(adapter), data] });
export const encodeRegisterRule = (takeId: Hex, module: string): Hex =>
  encodeFunctionData({ abi: takeVaultAbi, functionName: "registerRule", args: [takeId, addr(module)] });
export const encodeExit = (takeId: Hex, reason: number): Hex => encodeFunctionData({ abi: takeVaultAbi, functionName: "exit", args: [takeId, reason] });

/** Mirrors `DeleverageRoute` of ITakeVault.sol (S7). */
export interface VaultDeleverageRoute {
  /** The Bonzo debt repaid with the flash loan (e.g. USDC). */
  debtAsset: Address;
  /** The supplied asset sold to repay it (e.g. WHBAR). */
  collateralAsset: Address;
  /** Cap on the flash amount, in `debtAsset` base units; the vault repays min(maxRepay, its variable debt). */
  maxRepay: bigint;
  /** WAD; at least 1e18. The flash executor reverts the deleverage unless the health factor ends at or above it (or the debt is closed). */
  targetHealthFactor: bigint;
  /** The sale's minOut is the Chainlink fair value of the collateral sold less this slippage. */
  maxSlippageBps: number;
  /** Optional hop token of the swap path (zero address = direct). */
  via: Address;
}

/** `deleverage(takeId, reason)` reason a deleverage-capable rule module passes (RuleReasons.DELEVERAGE). */
export const VAULT_DELEVERAGE_REASON = 20;

const routeArg = (r: VaultDeleverageRoute) => ({
  debtAsset: addr(r.debtAsset),
  collateralAsset: addr(r.collateralAsset),
  maxRepay: r.maxRepay,
  targetHealthFactor: r.targetHealthFactor,
  maxSlippageBps: r.maxSlippageBps,
  via: addr(r.via),
});
export const encodeSetFlashExecutor = (executor: string): Hex => encodeFunctionData({ abi: takeVaultAbi, functionName: "setFlashExecutor", args: [addr(executor)] });
export const encodeApproveDeleverageTemplate = (codehash: Hex, allowed: boolean): Hex =>
  encodeFunctionData({ abi: takeVaultAbi, functionName: "approveDeleverageTemplate", args: [codehash, allowed] });
export const encodeSetDeleverageRoute = (takeId: Hex, route: VaultDeleverageRoute): Hex =>
  encodeFunctionData({ abi: takeVaultAbi, functionName: "setDeleverageRoute", args: [takeId, routeArg(route)] });
export const encodeDeleverage = (takeId: Hex, reason: number = VAULT_DELEVERAGE_REASON): Hex =>
  encodeFunctionData({ abi: takeVaultAbi, functionName: "deleverage", args: [takeId, reason] });

// ---------------------------------------------------------------------------------------------
// Adapters (the `data` argument of `execute`)
// ---------------------------------------------------------------------------------------------

export interface SwapCall {
  tokenIn: Address;
  amountIn: bigint;
  tokenOut: Address;
  minOut: bigint;
  path: Hex;
  deadline: bigint;
}

/** SaucerSwapV1Adapter.swapExactIn. Native HBAR in or out uses `NATIVE` with a WHBAR-ended path. */
export const encodeV1Swap = (c: SwapCall): Hex =>
  encodeFunctionData({ abi: saucerSwapV1AdapterAbi, functionName: "swapExactIn", args: [c.tokenIn, c.amountIn, c.tokenOut, c.minOut, c.path, c.deadline] });

/** SaucerSwapV2Adapter.swapExactIn (token to token). */
export const encodeV2Swap = (c: SwapCall): Hex =>
  encodeFunctionData({ abi: saucerSwapV2AdapterAbi, functionName: "swapExactIn", args: [c.tokenIn, c.amountIn, c.tokenOut, c.minOut, c.path, c.deadline] });

/** StaderAdapter.stake: HBAR (tinybars) to HBARX, `minOut` checked on the HBARX that arrives. */
export const encodeStaderStake = (hbarx: Address, hbarTinybars: bigint, minOut: bigint): Hex =>
  encodeFunctionData({ abi: staderAdapterAbi, functionName: "stake", args: [NATIVE, hbarTinybars, hbarx, minOut] });
export const encodeStaderUnstake = (hbarx: Address, amount: bigint): Hex =>
  encodeFunctionData({ abi: staderAdapterAbi, functionName: "unstake", args: [hbarx, amount, hbarx] });
export const encodeStaderClaim = (index: bigint): Hex =>
  encodeFunctionData({ abi: staderAdapterAbi, functionName: "claim", args: [NATIVE, 0n, NATIVE, index] });

export const encodeBonzoDeposit = (asset: Address, amount: bigint, aToken: Address): Hex =>
  encodeFunctionData({ abi: bonzoAdapterAbi, functionName: "deposit", args: [asset, amount, aToken] });
export const encodeBonzoWithdraw = (aToken: Address, amount: bigint, asset: Address, minOut: bigint): Hex =>
  encodeFunctionData({ abi: bonzoAdapterAbi, functionName: "withdraw", args: [aToken, amount, asset, minOut] });
export const encodeBonzoRepay = (asset: Address, amount: bigint): Hex =>
  encodeFunctionData({ abi: bonzoAdapterAbi, functionName: "repay", args: [asset, amount, asset] });
/** Needs the owner's `approveBorrowDelegation(debtToken, adapter, amount)` first. */
export const encodeBonzoBorrow = (asset: Address, amount: bigint): Hex =>
  encodeFunctionData({ abi: bonzoAdapterAbi, functionName: "borrow", args: [NATIVE, 0n, asset, amount] });

/** IVaultAdapter.exit, the call `TakeVault.exit` makes (exposed for simulations and tests). */
export const encodeAdapterExit = (tokenIn: Address, amountIn: bigint, tokenOut: Address, minOut: bigint, path: Hex): Hex =>
  encodeFunctionData({ abi: adapterExitAbi, functionName: "exit", args: [tokenIn, amountIn, tokenOut, minOut, path] });

/** Reads the adapter prefix `(tokenIn, amountIn, tokenOut)` from `execute` data, as the vault does. */
export function decodeAdapterPrefix(data: Hex): { selector: Hex; tokenIn: Address; amountIn: bigint; tokenOut: Address } | undefined {
  if (size(data) < 4 + 96) return undefined;
  const word = (i: number): Hex => slice(data, 4 + 32 * i, 4 + 32 * (i + 1));
  const a = (i: number): Address | undefined => {
    const w = word(i);
    if (!w.startsWith("0x000000000000000000000000")) return undefined;
    const candidate = `0x${w.slice(26)}`;
    return isAddress(candidate) ? addr(candidate) : undefined;
  };
  const tokenIn = a(0);
  const tokenOut = a(2);
  if (!tokenIn || !tokenOut) return undefined;
  return { selector: slice(data, 0, 4), tokenIn, amountIn: BigInt(word(1)), tokenOut };
}
