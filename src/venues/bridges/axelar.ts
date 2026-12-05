// Axelar Interchain Token Service bridge. Out: `ITS.interchainTransfer(tokenId, destinationChain, destinationAddress, amount, metadata, gasValue)`
// on the Hedera ITS, value = gasValue (tinybars on Hedera). The gas fee comes from Axelarscan `estimateITSFee`, an 18-dp wei-style number that
// is divided by 10^10 (Axelar's `gasScalingFactor` for Hedera) and rounded up to tinybars. The spender of an ITS transfer is the token's token
// manager (`tokenManagerAddress(tokenId)`), not the ITS contract. Metadata is always empty: a plain transfer, no destination call.
import { decodeFunctionResult, encodeFunctionData, getAddress } from "viem";
import type { Address as EvmAddress, Hex } from "viem";
import { TxRequestSchema } from "../../shared/schemas.js";
import { NoRouteError, VenueError, VenueRevertError } from "../common.js";
import type { VenueDeps } from "../types.js";
import { erc20ApproveAbi, itsAbi } from "./abi.js";
import { createBridgeAdapter, estimatedSeconds, weiToTinybar, type InInput, type OutInput, type ProtocolCtx, type ProtocolImpl } from "./adapter.js";
import { estimateAxelarItsFeeWei } from "./status.js";
import { AXELAR_ITS } from "./tokens.js";
import type { BridgeAdapter, BridgeChain, BridgeFeeQuote, BridgeFeeRequest, BridgeToken, RemoteTx } from "./types.js";

function requireTokenId(token: BridgeToken): Hex {
  if (!token.itsTokenId) throw new VenueError("axelar", "bad_registry", `${token.symbol} has no ITS token id`);
  return token.itsTokenId;
}

const apiName = (chain: BridgeChain): string => chain.axelarName!.toLowerCase();

const impl: ProtocolImpl = {
  protocol: "axelar",
  supportsChain: (c: BridgeChain) => c.axelarName !== undefined,

  async quoteOut(ctx: ProtocolCtx, req: BridgeFeeRequest, token: BridgeToken, dst: BridgeChain): Promise<BridgeFeeQuote> {
    const tokenId = requireTokenId(token);
    const wei = await estimateAxelarItsFeeWei(req.network, "hedera", apiName(dst), { ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}) });
    const gas = weiToTinybar(wei);
    if (gas <= 0n) throw new VenueError("axelar", "no_fee", "Axelarscan returned a zero fee");
    return {
      protocol: "axelar",
      direction: "out",
      network: req.network,
      token,
      srcChain: "hedera",
      dstChain: dst.key,
      amountIn: req.amount,
      // ITS mint/burn and lock/unlock managers are 1:1 (a flow limit on the token may reject large sends on-chain).
      amountOut: req.amount,
      fee: { token: "HBAR", amount: gas.toString(), nativeValue: gas.toString(), source: "api" },
      estimatedSeconds: estimatedSeconds("axelar", "out", dst.key),
      ...(token.tokenManager ? { spender: token.tokenManager } : {}),
      details: { its: AXELAR_ITS[req.network], tokenId, destinationChain: dst.axelarName!, gasValue: gas.toString(), feeWei: wei.toString() },
    };
  },

  encodeOut(input: OutInput) {
    const { network, token, dst, recipient, details } = input;
    const tokenId = requireTokenId(token);
    const gasValue = BigInt(String(details.gasValue ?? "0"));
    if (gasValue <= 0n) throw new VenueError("axelar", "bad_request", "the quote carries no gas value: quote again");
    const calldata = encodeFunctionData({
      abi: itsAbi,
      functionName: "interchainTransfer",
      // `destinationAddress` is the raw 20-byte address; metadata "0x" = no payload.
      args: [tokenId, dst.axelarName!, recipient.toLowerCase() as Hex, input.amount, "0x", gasValue],
    });
    return TxRequestSchema.parse({ target: AXELAR_ITS[network], calldata, value: gasValue.toString() });
  },

  approval(quote) {
    return quote.spender
      ? TxRequestSchema.parse({ target: quote.token.address, calldata: encodeFunctionData({ abi: erc20ApproveAbi, functionName: "approve", args: [quote.spender, quote.amountIn] }), value: "0" })
      : undefined;
  },

  async quoteIn(ctx: ProtocolCtx, req: BridgeFeeRequest, token: BridgeToken, src: BridgeChain): Promise<BridgeFeeQuote> {
    const tokenId = requireTokenId(token);
    const wei = await estimateAxelarItsFeeWei(req.network, apiName(src), "hedera", { ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}) });
    return {
      protocol: "axelar",
      direction: "in",
      network: req.network,
      token,
      srcChain: src.key,
      dstChain: "hedera",
      amountIn: req.amount,
      amountOut: req.amount,
      // Paid on the source chain in its native coin (wei); informational for the Hedera-side plan.
      fee: { token: "HBAR", amount: "0", nativeValue: "0", source: "api" },
      estimatedSeconds: estimatedSeconds("axelar", "in", src.key),
      details: { its: AXELAR_ITS[req.network], tokenId, remoteGasWei: wei.toString(), remoteChainId: src.evmChainId },
    };
  },

  async remoteTx(ctx: ProtocolCtx, input: InInput): Promise<RemoteTx> {
    const { network, token, src, recipient, details } = input;
    const tokenId = requireTokenId(token);
    const wei = BigInt(String(details.remoteGasWei ?? (await estimateAxelarItsFeeWei(network, apiName(src), "hedera", { ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}) }))));
    const its = AXELAR_ITS[network];
    let remoteToken: EvmAddress;
    let manager: EvmAddress;
    try {
      remoteToken = getAddress(decodeFunctionResult({ abi: itsAbi, functionName: "registeredTokenAddress", data: await ctx.remote(src, its, encodeFunctionData({ abi: itsAbi, functionName: "registeredTokenAddress", args: [tokenId] })) })) as EvmAddress;
      manager = getAddress(decodeFunctionResult({ abi: itsAbi, functionName: "tokenManagerAddress", data: await ctx.remote(src, its, encodeFunctionData({ abi: itsAbi, functionName: "tokenManagerAddress", args: [tokenId] })) })) as EvmAddress;
    } catch (error) {
      if (error instanceof VenueRevertError) throw new NoRouteError("axelar", token.symbol, src.key, `${token.symbol} is not registered with ITS on ${src.key}`);
      throw error;
    }
    return {
      chain: src.key,
      evmChainId: src.evmChainId,
      to: its,
      data: encodeFunctionData({ abi: itsAbi, functionName: "interchainTransfer", args: [tokenId, "hedera", recipient.toLowerCase() as Hex, input.amount, "0x", wei] }),
      value: wei.toString(),
      description: `Axelar ITS interchainTransfer ${input.amount} ${token.symbol} ${src.key} -> hedera to ${recipient}`,
      // Needed when the manager locks or burns from the sender; harmless otherwise.
      approve: { token: remoteToken, spender: manager, amount: input.amount.toString() },
    };
  },
};

export function createAxelarAdapter(deps: VenueDeps): BridgeAdapter {
  return createBridgeAdapter(impl, deps);
}

export { impl as axelarImpl };
