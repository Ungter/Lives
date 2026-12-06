// Calldata decoding for the post-core policy stage (PROPOSAL 6.5): re-check target, recipients, tokens and amounts of a formed tx.
// Known ABIs: ERC-20, WHBAR, SaucerSwap V1 (Uniswap-v2 router) and V2 (SwapRouter), Aave-v2 style pools (Bonzo), TakeVault.
// Anything else decodes to `undefined` and the engine asks for approval instead of guessing.
import { decodeFunctionData, getAddress, parseAbi, type Abi, type Hex } from "viem";

export const KNOWN_ABI = parseAbi([
  // ERC-20 / HTS facade
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function transferFrom(address from, address to, uint256 amount) returns (bool)",
  // WHBAR
  "function deposit() payable",
  "function withdraw(uint256 amount)",
  // SaucerSwap V1 router (Uniswap v2 style)
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function swapTokensForExactTokens(uint256 amountOut, uint256 amountInMax, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256, uint256, uint256)",
  "function addLiquidityETH(address token, uint256 amountTokenDesired, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline) payable returns (uint256, uint256, uint256)",
  "function removeLiquidity(address tokenA, address tokenB, uint256 liquidity, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256, uint256)",
  "function removeLiquidityETH(address token, uint256 liquidity, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline) returns (uint256, uint256)",
  // SaucerSwap V2 SwapRouter (Uniswap v3 style)
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "function refundETH() payable",
  "function unwrapWHBAR(uint256 amountMinimum, address recipient) payable",
  // Aave v2 pool (Bonzo Lend)
  "function deposit(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)",
  "function withdraw(address asset, uint256 amount, address to) returns (uint256)",
  "function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)",
  "function repay(address asset, uint256 amount, uint256 rateMode, address onBehalfOf) returns (uint256)",
  "function flashLoan(address receiverAddress, address[] assets, uint256[] amounts, uint256[] modes, address onBehalfOf, bytes params, uint16 referralCode)",
  "function liquidationCall(address collateralAsset, address debtAsset, address user, uint256 debtToCover, bool receiveAToken)",
  // TakeVault (PROPOSAL 6.7)
  "function execute(bytes32 takeId, address adapter, bytes data) returns (bytes)",
  "function exit(bytes32 takeId)",
]) satisfies Abi;

export interface DecodedAmount {
  /** Token address (lowercase). */
  token: string;
  amount: bigint;
}

/** What a bridge send (LayerZero OFT, CCIP router, Axelar ITS) does on the destination chain (N10); checked by `evaluateBridgeCall`. */
export interface DecodedBridge {
  protocol: "layerzero" | "ccip" | "axelar";
  /** Destination chain key from src/venues/bridges/chains.ts, or undefined when the chain id / selector / name is unknown. */
  dstChain: string | undefined;
  /** The destination identifier as it appears in the calldata (EID, selector or Axelar chain name). */
  dstChainRaw: string;
  /** Recipient on the destination chain, lowercase `0x` hex (a 20-byte EVM address when `recipientIsEvm`). */
  recipient: string;
  recipientIsEvm: boolean;
  /** Token on Hedera (lowercase EVM address), undefined when the calldata names a token we do not know. */
  token: string | undefined;
  amount: bigint;
  /** The send carries a payload (CCIP data, Axelar metadata, LayerZero compose message): arbitrary execution on the destination. */
  hasPayload: boolean;
}

export interface DecodedCall {
  functionName: string;
  selector: Hex;
  /** Every token address the call touches (path hops, assets), lowercase. */
  tokens: string[];
  /** Amounts the call may take from the sender (not minimums). */
  amountsIn: DecodedAmount[];
  /** Who receives funds or positions (lowercase). */
  recipients: string[];
  /** Spenders approved and adapters invoked: contracts that must themselves be allowlisted. */
  contracts: string[];
  /** Minimum output when the call declares one. */
  minOut?: bigint;
  /** The call consumes the tx's native value (WHBAR deposit, swapExactETH, LP with ETH). */
  usesNativeValue: boolean;
  /** Reduces risk (withdraw, repay, remove liquidity, exit): exempt from spend caps and approval. */
  riskReducing: boolean;
  /** An ERC-20 approval: checked against the per-tx cap and the spender allowlist only. */
  isApproval: boolean;
  /** Set by the bridge decoders (N10): the destination-side checks run in the policy engine. */
  bridge?: DecodedBridge;
  /** The decoder itself verified the call's target (e.g. a per-take rule module it knows), so the contract allowlist is not applied to it. */
  targetVerified?: boolean;
}

const lower = (a: unknown): string => String(a).toLowerCase();
const big = (v: unknown): bigint => (typeof v === "bigint" ? v : BigInt(v as string | number));
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);

/** Uniswap-v3 packed path: token (20 bytes) | fee (3 bytes) | token ... */
export function decodePackedPath(path: string): string[] {
  const hex = path.replace(/^0x/i, "");
  const out: string[] = [];
  for (let i = 0; i + 40 <= hex.length; i += 46) out.push(`0x${hex.slice(i, i + 40)}`.toLowerCase());
  return out;
}

function empty(functionName: string, selector: Hex): DecodedCall {
  return {
    functionName,
    selector,
    tokens: [],
    amountsIn: [],
    recipients: [],
    contracts: [],
    usesNativeValue: false,
    riskReducing: false,
    isApproval: false,
  };
}

function merge(into: DecodedCall, other: DecodedCall): void {
  into.tokens.push(...other.tokens);
  into.amountsIn.push(...other.amountsIn);
  into.recipients.push(...other.recipients);
  into.contracts.push(...other.contracts);
  into.usesNativeValue ||= other.usesNativeValue;
  into.riskReducing &&= other.riskReducing;
  into.isApproval &&= other.isApproval;
  if (other.minOut !== undefined) into.minOut = other.minOut;
}

/** Decodes calldata sent to `target`. Returns undefined for an unknown selector or malformed data. */
export function decodeCalldata(target: string, data: Hex): DecodedCall | undefined {
  const selector = data.slice(0, 10).toLowerCase() as Hex;
  let decoded: { functionName: string; args?: readonly unknown[] };
  try {
    decoded = decodeFunctionData({ abi: KNOWN_ABI, data }) as { functionName: string; args?: readonly unknown[] };
  } catch {
    return undefined;
  }
  const args = arr(decoded.args);
  const call = empty(decoded.functionName, selector);
  const key = `${decoded.functionName}/${args.length}`;
  const token = lower(target);
  switch (key) {
    case "approve/2":
      call.isApproval = true;
      call.tokens.push(token);
      call.contracts.push(lower(args[0]));
      call.amountsIn.push({ token, amount: big(args[1]) });
      break;
    case "transfer/2":
      call.tokens.push(token);
      call.recipients.push(lower(args[0]));
      call.amountsIn.push({ token, amount: big(args[1]) });
      break;
    case "transferFrom/3":
      call.tokens.push(token);
      call.recipients.push(lower(args[1]));
      call.amountsIn.push({ token, amount: big(args[2]) });
      break;
    case "deposit/0":
      call.usesNativeValue = true;
      break;
    case "withdraw/1":
      call.riskReducing = true;
      break;
    case "swapExactTokensForTokens/5":
    case "swapExactTokensForETH/5": {
      const path = arr(args[2]).map(lower);
      call.tokens.push(...path);
      if (path[0]) call.amountsIn.push({ token: path[0], amount: big(args[0]) });
      call.minOut = big(args[1]);
      call.recipients.push(lower(args[3]));
      break;
    }
    case "swapTokensForExactTokens/5": {
      const path = arr(args[2]).map(lower);
      call.tokens.push(...path);
      if (path[0]) call.amountsIn.push({ token: path[0], amount: big(args[1]) });
      call.minOut = big(args[0]);
      call.recipients.push(lower(args[3]));
      break;
    }
    case "swapExactETHForTokens/4": {
      call.tokens.push(...arr(args[1]).map(lower));
      call.usesNativeValue = true;
      call.minOut = big(args[0]);
      call.recipients.push(lower(args[2]));
      break;
    }
    case "addLiquidity/8":
      call.tokens.push(lower(args[0]), lower(args[1]));
      call.amountsIn.push({ token: lower(args[0]), amount: big(args[2]) }, { token: lower(args[1]), amount: big(args[3]) });
      call.recipients.push(lower(args[6]));
      break;
    case "addLiquidityETH/6":
      call.tokens.push(lower(args[0]));
      call.amountsIn.push({ token: lower(args[0]), amount: big(args[1]) });
      call.usesNativeValue = true;
      call.recipients.push(lower(args[4]));
      break;
    case "removeLiquidity/7":
      call.riskReducing = true;
      call.tokens.push(lower(args[0]), lower(args[1]));
      call.recipients.push(lower(args[5]));
      break;
    case "removeLiquidityETH/6":
      call.riskReducing = true;
      call.tokens.push(lower(args[0]));
      call.recipients.push(lower(args[4]));
      break;
    case "exactInput/1": {
      const p = args[0] as { path: string; recipient: string; amountIn: bigint; amountOutMinimum: bigint };
      const path = decodePackedPath(p.path);
      call.tokens.push(...path);
      if (path[0]) call.amountsIn.push({ token: path[0], amount: big(p.amountIn) });
      call.minOut = big(p.amountOutMinimum);
      call.recipients.push(lower(p.recipient));
      break;
    }
    case "exactInputSingle/1": {
      const p = args[0] as { tokenIn: string; tokenOut: string; recipient: string; amountIn: bigint; amountOutMinimum: bigint };
      call.tokens.push(lower(p.tokenIn), lower(p.tokenOut));
      call.amountsIn.push({ token: lower(p.tokenIn), amount: big(p.amountIn) });
      call.minOut = big(p.amountOutMinimum);
      call.recipients.push(lower(p.recipient));
      break;
    }
    case "multicall/1": {
      let first = true;
      const subs: DecodedCall[] = [];
      call.riskReducing = true;
      call.isApproval = true;
      for (const inner of arr(args[0])) {
        const sub = decodeCalldata(target, inner as Hex);
        if (!sub) return undefined;
        if (first) {
          call.riskReducing = sub.riskReducing;
          call.isApproval = sub.isApproval;
          first = false;
        }
        merge(call, sub);
          subs.push(sub);
      }
      // "Swap for HBAR": exactInput pays the router itself and unwrapWHBAR in the same multicall pays the HBAR out (and is checked
      // like any recipient). Without that unwrap the router would keep the funds, so the router stays a (disallowed) recipient then.
      if (subs.some((s) => s.functionName === "unwrapWHBAR")) call.recipients = call.recipients.filter((r) => r !== token);
      break;
    }
    case "refundETH/0":
      break;
    case "unwrapWHBAR/2":
      call.recipients.push(lower(args[1]));
      break;
    case "deposit/4":
      call.tokens.push(lower(args[0]));
      call.amountsIn.push({ token: lower(args[0]), amount: big(args[1]) });
      call.recipients.push(lower(args[2]));
      break;
    case "withdraw/3":
      call.riskReducing = true;
      call.tokens.push(lower(args[0]));
      call.recipients.push(lower(args[2]));
      break;
    case "borrow/5":
      call.tokens.push(lower(args[0]));
      call.amountsIn.push({ token: lower(args[0]), amount: big(args[1]) });
      call.recipients.push(lower(args[4]));
      break;
    case "repay/4":
      call.riskReducing = true;
      call.tokens.push(lower(args[0]));
      call.recipients.push(lower(args[3]));
      break;
    case "flashLoan/7": {
      const assets = arr(args[1]).map(lower);
      const amounts = arr(args[2]);
      call.tokens.push(...assets);
      assets.forEach((a, i) => call.amountsIn.push({ token: a, amount: big(amounts[i] ?? 0n) }));
      call.recipients.push(lower(args[0]), lower(args[4]));
      break;
    }
    case "liquidationCall/5":
      call.tokens.push(lower(args[0]), lower(args[1]));
      call.amountsIn.push({ token: lower(args[1]), amount: big(args[3]) });
      break;
    case "execute/3":
      call.contracts.push(lower(args[1]));
      break;
    case "exit/1":
      call.riskReducing = true;
      break;
    default:
      // Selector is in the ABI but has no extractor.
      return undefined;
  }
  return call;
}

/** Normalises an EVM address to its lowercase form; returns undefined if it is not an address. */
export function normAddress(value: string): string | undefined {
  try {
    return getAddress(value).toLowerCase();
  } catch {
    return undefined;
  }
}
