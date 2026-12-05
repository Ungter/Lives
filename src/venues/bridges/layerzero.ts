// LayerZero V2 OFT bridge. Out (Hedera -> remote): `OFT.send` on the token's OFT contract on Hedera (USDT0), fee from `quoteSend`.
// In (remote -> Hedera): the matching OFT on the source chain, found as `peers(eid)` of the Hedera OFT; built for the user's wallet to sign.
// Fees are paid in HBAR (msg.value, TINYBARS on Hedera; `quoteSend` already answers in tinybars). OApp requires msg.value == nativeFee exactly.
import { decodeFunctionResult, encodeFunctionData, getAddress } from "viem";
import type { Address as EvmAddress, Hex } from "viem";
import { TxRequestSchema } from "../../shared/schemas.js";
import { NoRouteError, VenueError, VenueRevertError } from "../common.js";
import type { VenueDeps } from "../types.js";
import { erc20ApproveAbi, oftAbi } from "./abi.js";
import { createBridgeAdapter, estimatedSeconds, QUOTE_PLACEHOLDER_RECIPIENT, toBytes32, type InInput, type OutInput, type ProtocolCtx, type ProtocolImpl } from "./adapter.js";
import { HEDERA_IDS } from "./chains.js";
import type { BridgeAdapter, BridgeChain, BridgeFeeQuote, BridgeFeeRequest, BridgeToken, RemoteTx } from "./types.js";

interface SendParam {
  dstEid: number;
  to: Hex;
  amountLD: bigint;
  minAmountLD: bigint;
  extraOptions: Hex;
  composeMsg: Hex;
  oftCmd: Hex;
}

function sendParam(dstEid: number, to: Hex, amountLD: bigint, minAmountLD: bigint): SendParam {
  return { dstEid, to, amountLD, minAmountLD, extraOptions: "0x", composeMsg: "0x", oftCmd: "0x" };
}

/** OFT removes the dust below the shared-decimals precision before sending. */
export function removeDust(amount: bigint, decimals: number, sharedDecimals: number): bigint {
  if (decimals <= sharedDecimals) return amount;
  const unit = 10n ** BigInt(decimals - sharedDecimals);
  return (amount / unit) * unit;
}

async function readQuoteSend(read: (to: EvmAddress, data: Hex) => Promise<Hex>, oft: EvmAddress, p: SendParam): Promise<{ nativeFee: bigint; lzTokenFee: bigint }> {
  const raw = await read(oft, encodeFunctionData({ abi: oftAbi, functionName: "quoteSend", args: [p, false] }));
  const out = decodeFunctionResult({ abi: oftAbi, functionName: "quoteSend", data: raw });
  return { nativeFee: out.nativeFee, lzTokenFee: out.lzTokenFee };
}

/** `quoteOFT`: what the destination receives and the OFT's per-transfer limits. Absent on exotic OFTs: the caller falls back to amountLD. */
async function readQuoteOft(read: (to: EvmAddress, data: Hex) => Promise<Hex>, oft: EvmAddress, p: SendParam): Promise<{ received: bigint; max: bigint } | undefined> {
  try {
    const raw = await read(oft, encodeFunctionData({ abi: oftAbi, functionName: "quoteOFT", args: [p] }));
    const [limit, , receipt] = decodeFunctionResult({ abi: oftAbi, functionName: "quoteOFT", data: raw });
    return { received: receipt.amountReceivedLD, max: limit.maxAmountLD };
  } catch (error) {
    if (error instanceof VenueRevertError) return undefined;
    throw error;
  }
}

const impl: ProtocolImpl = {
  protocol: "layerzero",
  supportsChain: (c: BridgeChain) => c.lzEid !== undefined,

  async quoteOut(ctx: ProtocolCtx, req: BridgeFeeRequest, token: BridgeToken, dst: BridgeChain): Promise<BridgeFeeQuote> {
    if (!token.oft) throw new VenueError("layerzero", "bad_registry", `${token.symbol} has no OFT contract`);
    const read = ctx.read(req.network);
    const amountLD = removeDust(req.amount, token.decimals, token.sharedDecimals ?? 6);
    if (amountLD === 0n) throw new VenueError("layerzero", "amount_too_small", `amount is below the OFT precision of ${token.symbol}`);
    const p = sendParam(dst.lzEid!, toBytes32(QUOTE_PLACEHOLDER_RECIPIENT), amountLD, amountLD);
    const limits = await readQuoteOft(read, token.oft, p);
    if (limits && amountLD > limits.max) throw new VenueError("layerzero", "over_limit", `amount exceeds the OFT limit ${limits.max} for ${token.symbol}`);
    const received = limits?.received ?? amountLD;
    const fee = await readQuoteSend(read, token.oft, p);
    if (fee.nativeFee <= 0n) throw new VenueError("layerzero", "no_fee", "quoteSend returned a zero fee");
    return {
      protocol: "layerzero",
      direction: "out",
      network: req.network,
      token,
      srcChain: "hedera",
      dstChain: dst.key,
      amountIn: amountLD,
      amountOut: received,
      // quoteSend on Hedera answers in tinybars (msg.value units); there is no ERC-20 fee option on the OFT standard.
      fee: { token: "HBAR", amount: fee.nativeFee.toString(), nativeValue: fee.nativeFee.toString(), source: "contract" },
      estimatedSeconds: estimatedSeconds("layerzero", "out", dst.key),
      spender: token.oft,
      details: { oft: token.oft, dstEid: dst.lzEid!, amountLD: amountLD.toString(), minAmountLD: received.toString(), nativeFee: fee.nativeFee.toString(), lzTokenFee: "0" },
    };
  },

  encodeOut(input: OutInput) {
    const { token, dst, recipient, account, details } = input;
    if (!token.oft) throw new VenueError("layerzero", "bad_registry", `${token.symbol} has no OFT contract`);
    const dstEid = Number(details.dstEid ?? dst.lzEid);
    if (dstEid !== dst.lzEid) throw new VenueError("layerzero", "bad_request", "quote and destination chain disagree");
    const amountLD = BigInt(String(details.amountLD ?? input.amount));
    const minAmountLD = BigInt(String(details.minAmountLD ?? amountLD));
    const nativeFee = BigInt(String(details.nativeFee ?? "0"));
    if (nativeFee <= 0n) throw new VenueError("layerzero", "bad_request", "the quote carries no fee: quote again");
    const calldata = encodeFunctionData({
      abi: oftAbi,
      functionName: "send",
      args: [sendParam(dstEid, toBytes32(recipient), amountLD, minAmountLD), { nativeFee, lzTokenFee: 0n }, account],
    });
    // value is in tinybars; lib/rpc.ts converts it for JSON-RPC sends.
    return TxRequestSchema.parse({ target: token.oft, calldata, value: nativeFee.toString() });
  },

  approval(quote) {
    // OFT adapters (USDT0 on Hedera: approvalRequired() == true) pull the token with transferFrom.
    const spender = quote.spender;
    return spender && quote.token.oft
      ? TxRequestSchema.parse({ target: quote.token.address, calldata: encodeFunctionData({ abi: erc20ApproveAbi, functionName: "approve", args: [spender, quote.amountIn] }), value: "0" })
      : undefined;
  },

  async quoteIn(ctx: ProtocolCtx, req: BridgeFeeRequest, token: BridgeToken, src: BridgeChain): Promise<BridgeFeeQuote> {
    if (!token.oft) throw new VenueError("layerzero", "bad_registry", `${token.symbol} has no OFT contract`);
    const remote = await remoteOft(ctx, req.network, token, src);
    const amountLD = removeDust(req.amount, token.decimals, token.sharedDecimals ?? 6);
    if (amountLD === 0n) throw new VenueError("layerzero", "amount_too_small", `amount is below the OFT precision of ${token.symbol}`);
    const hederaEid = HEDERA_IDS[req.network].lzEid;
    const p = sendParam(hederaEid, toBytes32(QUOTE_PLACEHOLDER_RECIPIENT), amountLD, amountLD);
    const raw = await ctx.remote(src, remote, encodeFunctionData({ abi: oftAbi, functionName: "quoteSend", args: [p, false] }));
    const fee = decodeFunctionResult({ abi: oftAbi, functionName: "quoteSend", data: raw });
    return {
      protocol: "layerzero",
      direction: "in",
      network: req.network,
      token,
      srcChain: src.key,
      dstChain: "hedera",
      amountIn: amountLD,
      amountOut: amountLD,
      // The fee is paid on the source chain in its native coin (wei, 18 dp), not in HBAR: it is informational for the Hedera-side plan.
      fee: { token: "HBAR", amount: "0", nativeValue: "0", source: "contract" },
      estimatedSeconds: estimatedSeconds("layerzero", "in", src.key),
      details: { remoteOft: remote, hederaEid, amountLD: amountLD.toString(), remoteNativeFeeWei: fee.nativeFee.toString(), remoteChainId: src.evmChainId },
    };
  },

  async remoteTx(ctx: ProtocolCtx, input: InInput): Promise<RemoteTx> {
    const { token, src, recipient, sender, details } = input;
    const remote = (details.remoteOft ? getAddress(String(details.remoteOft)) : await remoteOft(ctx, input.network, token, src)) as EvmAddress;
    const amountLD = BigInt(String(details.amountLD ?? input.amount));
    const hederaEid = HEDERA_IDS[input.network].lzEid;
    const p = sendParam(hederaEid, toBytes32(recipient), amountLD, amountLD);
    const feeRaw = await ctx.remote(src, remote, encodeFunctionData({ abi: oftAbi, functionName: "quoteSend", args: [p, false] }));
    const fee = decodeFunctionResult({ abi: oftAbi, functionName: "quoteSend", data: feeRaw });
    // An OFT adapter (lock/unlock, e.g. USDT0 on Ethereum) needs an allowance on the underlying token; a native OFT burns without one.
    let approve: RemoteTx["approve"];
    try {
      const needs = decodeFunctionResult({ abi: oftAbi, functionName: "approvalRequired", data: await ctx.remote(src, remote, encodeFunctionData({ abi: oftAbi, functionName: "approvalRequired" })) });
      if (needs) {
        const underlying = decodeFunctionResult({ abi: oftAbi, functionName: "token", data: await ctx.remote(src, remote, encodeFunctionData({ abi: oftAbi, functionName: "token" })) });
        approve = { token: getAddress(underlying) as EvmAddress, spender: remote, amount: amountLD.toString() };
      }
    } catch (error) {
      if (!(error instanceof VenueRevertError)) throw error;
    }
    return {
      chain: src.key,
      evmChainId: src.evmChainId,
      to: remote,
      data: encodeFunctionData({ abi: oftAbi, functionName: "send", args: [p, { nativeFee: fee.nativeFee, lzTokenFee: 0n }, sender] }),
      value: fee.nativeFee.toString(),
      description: `LayerZero OFT.send ${amountLD} ${token.symbol} ${src.key} -> hedera to ${recipient}`,
      ...(approve ? { approve } : {}),
    };
  },
};

/** The OFT on `src` that peers with the Hedera OFT: `peers(srcEid)` read from the Hedera contract (a zero peer means no lane). */
async function remoteOft(ctx: ProtocolCtx, network: BridgeFeeRequest["network"], token: BridgeToken, src: BridgeChain): Promise<EvmAddress> {
  const raw = await ctx.read(network)(token.oft!, encodeFunctionData({ abi: oftAbi, functionName: "peers", args: [src.lzEid!] }));
  const peer = decodeFunctionResult({ abi: oftAbi, functionName: "peers", data: raw });
  const hex = peer.slice(2);
  if (/^0+$/.test(hex)) throw new NoRouteError("layerzero", token.symbol, src.key, `the ${token.symbol} OFT has no peer on ${src.key}`);
  return getAddress(`0x${hex.slice(24)}`) as EvmAddress;
}

export function createLayerZeroAdapter(deps: VenueDeps): BridgeAdapter {
  return createBridgeAdapter(impl, deps);
}

export { impl as layerZeroImpl };
