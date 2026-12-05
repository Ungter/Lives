// Chainlink CCIP bridge (out only). `Router.ccipSend` on the Hedera router with a token-only message (empty data, no destination execution):
// the receiver is our own address on the destination chain. Fee from `Router.getFee`, payable in HBAR (native, msg.value in tinybars),
// WHBAR (8 dp) or LINK (18 dp). Bridge-in needs the source chain's router and token pool addresses, which are not in the registry: refused.
import { decodeFunctionResult, encodeFunctionData } from "viem";
import type { Address as EvmAddress, Hex } from "viem";
import { TxRequestSchema } from "../../shared/schemas.js";
import { VenueError } from "../common.js";
import type { VenueDeps } from "../types.js";
import { ccipExtraArgsV2, ccipRouterAbi, erc20ApproveAbi } from "./abi.js";
import { createBridgeAdapter, estimatedSeconds, QUOTE_PLACEHOLDER_RECIPIENT, toBytes32, ZERO_ADDRESS, type OutInput, type ProtocolCtx, type ProtocolImpl } from "./adapter.js";
import { FIXED_CONTRACTS } from "./tokens.js";
import type { BridgeAdapter, BridgeChain, BridgeFeeQuote, BridgeFeeRequest, BridgeFeeToken, BridgeToken } from "./types.js";

interface CcipMessage {
  receiver: Hex;
  data: Hex;
  tokenAmounts: { token: EvmAddress; amount: bigint }[];
  feeToken: EvmAddress;
  extraArgs: Hex;
}

function message(token: BridgeToken, amount: bigint, receiver: Hex, feeToken: EvmAddress): CcipMessage {
  return { receiver, data: "0x", tokenAmounts: [{ token: token.address, amount }], feeToken, extraArgs: ccipExtraArgsV2() };
}

export function feeTokenAddress(network: BridgeFeeRequest["network"], feeToken: BridgeFeeToken): EvmAddress {
  const c = FIXED_CONTRACTS[network];
  return feeToken === "HBAR" ? ZERO_ADDRESS : feeToken === "WHBAR" ? c.whbar : c.link;
}

const impl: ProtocolImpl = {
  protocol: "ccip",
  supportsChain: (c: BridgeChain) => c.ccipSelector !== undefined,

  async quoteOut(ctx: ProtocolCtx, req: BridgeFeeRequest, token: BridgeToken, dst: BridgeChain): Promise<BridgeFeeQuote> {
    const router = FIXED_CONTRACTS[req.network].ccipRouter;
    const feeToken: BridgeFeeToken = req.feeToken ?? "HBAR";
    const selector = BigInt(dst.ccipSelector!);
    const msg = message(token, req.amount, toBytes32(QUOTE_PLACEHOLDER_RECIPIENT), feeTokenAddress(req.network, feeToken));
    const raw = await ctx.read(req.network)(router, encodeFunctionData({ abi: ccipRouterAbi, functionName: "getFee", args: [selector, msg] }));
    const fee = decodeFunctionResult({ abi: ccipRouterAbi, functionName: "getFee", data: raw });
    if (fee <= 0n) throw new VenueError("ccip", "no_fee", "getFee returned zero");
    return {
      protocol: "ccip",
      direction: "out",
      network: req.network,
      token,
      srcChain: "hedera",
      dstChain: dst.key,
      amountIn: req.amount,
      // CCT lock/burn-and-mint pools move the amount 1:1 (zero slippage; a pool may charge a bps fee, shown by the CCIP API message `fees`).
      amountOut: req.amount,
      fee: { token: feeToken, amount: fee.toString(), nativeValue: feeToken === "HBAR" ? fee.toString() : "0", source: "contract" },
      estimatedSeconds: estimatedSeconds("ccip", "out", dst.key),
      spender: router,
      details: { router, selector: dst.ccipSelector!, feeTokenAddress: msg.feeToken },
    };
  },

  encodeOut(input: OutInput) {
    const { network, token, dst, recipient, details } = input;
    const router = FIXED_CONTRACTS[network].ccipRouter;
    const feeToken = String(details.feeToken ?? "HBAR") as BridgeFeeToken;
    if (feeToken !== "HBAR" && feeToken !== "WHBAR" && feeToken !== "LINK") throw new VenueError("ccip", "bad_request", `unknown fee token ${feeToken}`);
    const feeAmount = BigInt(String(details.feeAmount ?? "0"));
    if (feeAmount <= 0n) throw new VenueError("ccip", "bad_request", "the quote carries no fee: quote again");
    const msg = message(token, input.amount, toBytes32(recipient), feeTokenAddress(network, feeToken));
    const calldata = encodeFunctionData({ abi: ccipRouterAbi, functionName: "ccipSend", args: [BigInt(dst.ccipSelector!), msg] });
    // Native fee: msg.value is the fee in tinybars. ERC-20 fee: nothing attached, the router pulls the fee token (allowance needed).
    return TxRequestSchema.parse({ target: router, calldata, value: feeToken === "HBAR" ? feeAmount.toString() : "0" });
  },

  approval(quote) {
    return quote.spender
      ? TxRequestSchema.parse({ target: quote.token.address, calldata: encodeFunctionData({ abi: erc20ApproveAbi, functionName: "approve", args: [quote.spender, quote.amountIn] }), value: "0" })
      : undefined;
  },
};

export function createCcipAdapter(deps: VenueDeps): BridgeAdapter {
  return createBridgeAdapter(impl, deps);
}

export { impl as ccipImpl };
