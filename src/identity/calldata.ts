// Pure calldata builders for the ERC-8004 registries and a policy decoder that recognises exactly these three calls.
// Nothing here sends anything: service.ts hands the TxRequest to a policy-gated, LIVE_TX-gated sender.
import { decodeFunctionData, encodeFunctionData, getAddress, keccak256, toBytes, type Hex } from "viem";
import type { DecodedCall } from "../policy/abis.js";
import type { TxRequest } from "../shared/schemas.js";
import { identityRegistryAbi, reputationRegistryAbi } from "./abis.js";
import type { Erc8004Registries } from "./registries.js";

export const encodeRegister = (agentURI: string): Hex => encodeFunctionData({ abi: identityRegistryAbi, functionName: "register", args: [agentURI] });
export const encodeSetAgentURI = (agentId: bigint, newURI: string): Hex => encodeFunctionData({ abi: identityRegistryAbi, functionName: "setAgentURI", args: [agentId, newURI] });

export interface FeedbackArgs {
  agentId: bigint;
  value: bigint;
  valueDecimals: number;
  tag1: string;
  tag2: string;
  endpoint: string;
  feedbackURI: string;
  feedbackHash: Hex;
}

export function encodeGiveFeedback(a: FeedbackArgs): Hex {
  if (!Number.isInteger(a.valueDecimals) || a.valueDecimals < 0 || a.valueDecimals > 18) throw new RangeError("valueDecimals must be 0..18");
  if (a.value < -(2n ** 127n) || a.value >= 2n ** 127n) throw new RangeError("value does not fit int128");
  return encodeFunctionData({
    abi: reputationRegistryAbi,
    functionName: "giveFeedback",
    args: [a.agentId, a.value, a.valueDecimals, a.tag1, a.tag2, a.endpoint, a.feedbackURI, a.feedbackHash],
  });
}

/** keccak256 of the exact bytes a feedbackURI serves (the registry's integrity hash for non-content-addressed URIs). */
export const keccakText = (text: string): Hex => keccak256(toBytes(text));

export const registerTx = (registries: Erc8004Registries, agentURI: string): TxRequest => ({ target: registries.identity, calldata: encodeRegister(agentURI), value: "0" });
export const setAgentUriTx = (registries: Erc8004Registries, agentId: bigint, newURI: string): TxRequest => ({ target: registries.identity, calldata: encodeSetAgentURI(agentId, newURI), value: "0" });
export const giveFeedbackTx = (registries: Erc8004Registries, args: FeedbackArgs): TxRequest => ({ target: registries.reputation, calldata: encodeGiveFeedback(args), value: "0" });

const SELECTORS: Record<string, "identity" | "reputation"> = {
  register: "identity",
  setAgentURI: "identity",
  giveFeedback: "reputation",
};

/** Decodes the allowed calls (register, setAgentURI on the Identity Registry; giveFeedback on the Reputation Registry); anything else is undefined. */
export function decodeIdentityCall(registries: Pick<Erc8004Registries, "identity" | "reputation">, target: string, calldata: Hex): { functionName: string; args: readonly unknown[] } | undefined {
  const which = getAddress(target) === getAddress(registries.identity) ? "identity" : getAddress(target) === getAddress(registries.reputation) ? "reputation" : undefined;
  if (!which) return undefined;
  try {
    const decoded = decodeFunctionData({ abi: which === "identity" ? identityRegistryAbi : reputationRegistryAbi, data: calldata }) as { functionName: string; args?: readonly unknown[] };
    if (SELECTORS[decoded.functionName] !== which) return undefined;
    // register(string, metadata[]) and register() are not built by this module: keep the allowed surface exactly the one-argument form.
    if (decoded.functionName === "register" && (decoded.args?.length ?? 0) !== 1) return undefined;
    return { functionName: decoded.functionName, args: decoded.args ?? [] };
  } catch {
    return undefined;
  }
}

/** A CalldataDecoder for the policy engine: these calls move no funds and touch no token, so caps and recipients do not apply. */
export function createIdentityDecoder(registries: Pick<Erc8004Registries, "identity" | "reputation">): (target: string, calldata: Hex) => DecodedCall | undefined {
  return (target, calldata) => {
    const call = decodeIdentityCall(registries, target, calldata);
    if (!call) return undefined;
    return { functionName: call.functionName, selector: calldata.slice(0, 10).toLowerCase() as Hex, tokens: [], amountsIn: [], recipients: [], contracts: [], usesNativeValue: false, riskReducing: false, isApproval: false };
  };
}
