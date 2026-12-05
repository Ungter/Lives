// Policy for bridge sends (PROPOSAL 6.5 postCore, N10): calldata decoders for the LayerZero OFT, the CCIP router and the Axelar ITS plus the
// destination-side rules the engine applies to the decoded send: allowlisted target and token, destination chain known, recipient is OUR
// address on that chain, no destination payload, amount within the caps. Pure and deterministic; the engine fails closed without a policy.
import { decodeFunctionData, getAddress } from "viem";
import type { Env } from "../../config/env.js";
import type { DecodedBridge, DecodedCall } from "../../policy/abis.js";
import type { Network } from "../../shared/schemas.js";
import { ccipRouterAbi, itsAbi, oftAbi } from "./abi.js";
import { chainByAxelarName, chainByCcipSelector, chainByLzEid } from "./chains.js";
import { bridgeTokens, FIXED_CONTRACTS, findBridgeTokenByAddress } from "./tokens.js";
import type { BridgeToken } from "./types.js";

export type CalldataDecoder = (target: string, calldata: `0x${string}`) => DecodedCall | undefined;

const lower = (v: unknown): string => String(v).toLowerCase();
const ZERO = "0x0000000000000000000000000000000000000000";

export interface BridgePolicy {
  /** Destination chain key (or `*` for every EVM chain) -> lowercase addresses we own there. */
  ownAddresses: Readonly<Record<string, readonly string[]>>;
  /** Largest USD value of one bridge transaction. */
  maxUsdPerTx: number;
  /** Chain keys a bridge may reach; omitted: every chain in the registry. */
  allowedChains?: readonly string[];
  /** Per-token cap in base units, keyed by the lowercase Hedera token address. */
  maxTokenAmount?: Readonly<Record<string, bigint>>;
}

export interface BridgeViolation {
  rule: string;
  message: string;
}

/** Splits a 32-byte padded value into the address it holds (first 12 bytes zero) or keeps the raw hex. */
function fromBytes32(hex: string): { value: string; isEvm: boolean } {
  const h = hex.toLowerCase();
  if (/^0x0{24}[0-9a-f]{40}$/.test(h)) return { value: `0x${h.slice(26)}`, isEvm: true };
  return { value: h, isEvm: false };
}

function base(functionName: string, selector: string): DecodedCall {
  return { functionName, selector: selector as `0x${string}`, tokens: [], amountsIn: [], recipients: [], contracts: [], usesNativeValue: false, riskReducing: false, isApproval: false };
}

/** Decoders for the three bridge entry points on `network`; each answers only for its own contract and returns undefined otherwise. */
export function createBridgeDecoders(network: Network): CalldataDecoder[] {
  const fixed = FIXED_CONTRACTS[network];
  const ofts = new Map<string, BridgeToken>();
  for (const t of bridgeTokens(network, "layerzero")) if (t.oft) ofts.set(t.oft.toLowerCase(), t);

  const layerzero: CalldataDecoder = (target, calldata) => {
    const token = ofts.get(target.toLowerCase());
    if (!token) return undefined;
    let d: { functionName: string; args?: readonly unknown[] };
    try {
      d = decodeFunctionData({ abi: oftAbi, data: calldata }) as typeof d;
    } catch {
      return undefined;
    }
    if (d.functionName !== "send") return undefined;
    const [p, , refund] = d.args as [{ dstEid: number; to: string; amountLD: bigint; minAmountLD: bigint; composeMsg: string; oftCmd: string }, unknown, string];
    const call = base("send", calldata.slice(0, 10).toLowerCase());
    const to = fromBytes32(p.to);
    call.tokens.push(token.address.toLowerCase());
    call.amountsIn.push({ token: token.address.toLowerCase(), amount: p.amountLD });
    call.minOut = p.minAmountLD;
    call.recipients.push(lower(refund));
    call.usesNativeValue = true;
    call.bridge = {
      protocol: "layerzero",
      dstChain: chainByLzEid(network, Number(p.dstEid))?.key,
      dstChainRaw: String(p.dstEid),
      recipient: to.value,
      recipientIsEvm: to.isEvm,
      token: token.address.toLowerCase(),
      amount: p.amountLD,
      hasPayload: p.composeMsg !== "0x" || p.oftCmd !== "0x",
    };
    return call;
  };

  const ccip: CalldataDecoder = (target, calldata) => {
    if (target.toLowerCase() !== fixed.ccipRouter.toLowerCase()) return undefined;
    let d: { functionName: string; args?: readonly unknown[] };
    try {
      d = decodeFunctionData({ abi: ccipRouterAbi, data: calldata }) as typeof d;
    } catch {
      return undefined;
    }
    if (d.functionName !== "ccipSend") return undefined;
    const [selector, msg] = d.args as [bigint, { receiver: string; data: string; tokenAmounts: { token: string; amount: bigint }[]; feeToken: string }];
    const call = base("ccipSend", calldata.slice(0, 10).toLowerCase());
    for (const ta of msg.tokenAmounts) {
      call.tokens.push(lower(ta.token));
      call.amountsIn.push({ token: lower(ta.token), amount: ta.amount });
    }
    const feeToken = lower(msg.feeToken);
    if (feeToken === ZERO) call.usesNativeValue = true;
    else call.contracts.push(feeToken); // the fee token must itself be on the contract allowlist (LINK / WHBAR)
    const to = fromBytes32(msg.receiver);
    const only = msg.tokenAmounts.length === 1 ? msg.tokenAmounts[0] : undefined;
    call.bridge = {
      protocol: "ccip",
      dstChain: chainByCcipSelector(network, selector)?.key,
      dstChainRaw: selector.toString(),
      recipient: to.value,
      recipientIsEvm: to.isEvm,
      token: only ? lower(only.token) : undefined,
      amount: only?.amount ?? msg.tokenAmounts.reduce((s, t) => s + t.amount, 0n),
      hasPayload: msg.data !== "0x",
    };
    return call;
  };

  const axelar: CalldataDecoder = (target, calldata) => {
    if (target.toLowerCase() !== fixed.axelarIts.toLowerCase()) return undefined;
    let d: { functionName: string; args?: readonly unknown[] };
    try {
      d = decodeFunctionData({ abi: itsAbi, data: calldata }) as typeof d;
    } catch {
      return undefined;
    }
    if (d.functionName !== "interchainTransfer") return undefined;
    const [tokenId, chainName, dest, amount, metadata] = d.args as [string, string, string, bigint, string, bigint];
    const token = bridgeTokens(network, "axelar").find((t) => t.itsTokenId?.toLowerCase() === tokenId.toLowerCase());
    const call = base("interchainTransfer", calldata.slice(0, 10).toLowerCase());
    if (token) {
      call.tokens.push(token.address.toLowerCase());
      call.amountsIn.push({ token: token.address.toLowerCase(), amount });
    }
    call.usesNativeValue = true;
    const destHex = dest.toLowerCase();
    call.bridge = {
      protocol: "axelar",
      dstChain: chainByAxelarName(network, chainName)?.key,
      dstChainRaw: chainName,
      recipient: destHex,
      recipientIsEvm: /^0x[0-9a-f]{40}$/.test(destHex),
      token: token?.address.toLowerCase(),
      amount,
      hasPayload: metadata !== "0x",
    };
    return call;
  };

  return [layerzero, ccip, axelar];
}

/** The destination-side verdicts for a decoded bridge send (postCore). `policy` undefined = bridging is not configured: deny. */
export function evaluateBridgeCall(bridge: DecodedBridge, policy: BridgePolicy | undefined, ctx: { usd: number; network: Network }): BridgeViolation[] {
  const out: BridgeViolation[] = [];
  const v = (rule: string, message: string): void => void out.push({ rule, message });
  if (!policy) {
    v("bridge_unconfigured", `${bridge.protocol} bridge sends are disabled: no bridge policy is configured`);
    return out;
  }
  if (bridge.amount <= 0n) v("bridge_zero_amount", "a bridge send must move a positive amount");
  const known = bridge.dstChain;
  if (!known) v("bridge_destination_not_allowed", `destination ${bridge.dstChainRaw} is not a ${bridge.protocol} chain in the registry`);
  else if (policy.allowedChains && !policy.allowedChains.includes(known)) v("bridge_destination_not_allowed", `destination ${known} is not allowed (allowed: ${policy.allowedChains.join(", ")})`);
  if (!bridge.token) v("bridge_token_not_allowed", "the token being bridged is not in the bridge registry");
  else if (!findBridgeTokenByAddress(ctx.network, bridge.token, bridge.protocol)) v("bridge_token_not_allowed", `token ${bridge.token} is not bridgeable with ${bridge.protocol} on ${ctx.network}`);
  else if (known) {
    const t = findBridgeTokenByAddress(ctx.network, bridge.token, bridge.protocol)!;
    if (!t.remotes.includes(known)) v("bridge_destination_not_allowed", `${t.symbol} has no ${bridge.protocol} lane to ${known}`);
  }
  if (bridge.hasPayload) v("bridge_payload_not_allowed", "bridge sends may not carry a destination payload (data / metadata / compose message)");
  if (!bridge.recipientIsEvm) {
    v("bridge_recipient_not_own", `recipient ${bridge.recipient} is not a plain EVM address; only our own EVM addresses may receive`);
  } else {
    const own = new Set([...(known ? (policy.ownAddresses[known] ?? []) : []), ...(policy.ownAddresses["*"] ?? [])].map((a) => a.toLowerCase()));
    if (!own.has(bridge.recipient.toLowerCase())) {
      v("bridge_recipient_not_own", `recipient ${bridge.recipient} is not one of our addresses on ${known ?? bridge.dstChainRaw}${own.size === 0 ? " (none configured)" : ""}`);
    }
  }
  if (ctx.usd > policy.maxUsdPerTx) v("bridge_amount_cap", `$${ctx.usd.toFixed(2)} exceeds the per-bridge cap of $${policy.maxUsdPerTx}`);
  const tokenCap = bridge.token ? policy.maxTokenAmount?.[bridge.token] : undefined;
  if (tokenCap !== undefined && bridge.amount > tokenCap) v("bridge_amount_cap", `${bridge.amount} base units exceeds the token cap of ${tokenCap}`);
  return out;
}

/** Bridge policy from env: our own destination addresses (default: the operator's EVM address on every EVM chain) and the USD cap. */
export function bridgePolicyFromEnv(env: Pick<Env, "BRIDGE_DEST_ADDRESSES" | "BRIDGE_MAX_PER_TX_USD">, account: string | undefined): BridgePolicy {
  const own: Record<string, string[]> = {};
  if (env.BRIDGE_DEST_ADDRESSES) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.BRIDGE_DEST_ADDRESSES);
    } catch {
      throw new Error("BRIDGE_DEST_ADDRESSES must be JSON like {\"ethereum\":[\"0x..\"],\"*\":[\"0x..\"]}");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("BRIDGE_DEST_ADDRESSES must be a JSON object of chain -> address list");
    for (const [chain, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list) || !list.every((a) => typeof a === "string")) throw new Error(`BRIDGE_DEST_ADDRESSES.${chain} must be a list of addresses`);
      own[chain.toLowerCase()] = list.map((a) => getAddress(a).toLowerCase());
    }
  } else if (account) {
    // The operator key is ECDSA: the same key controls the same EVM address on every EVM chain.
    own["*"] = [account.toLowerCase()];
  }
  return { ownAddresses: own, maxUsdPerTx: env.BRIDGE_MAX_PER_TX_USD };
}
