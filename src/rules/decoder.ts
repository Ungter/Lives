// Policy decoder for the rule module factory (PROPOSAL 6.8): `create(vault, takeId, nodes)` spends nothing, moves no tokens and names no
// token, so the engine only needs to know the call (otherwise an unknown selector means needs_approval). The target must still be on the
// contract allowlist. Module addresses are never allowlisted (a new clone per take); the vault authorizes their code hash on-chain.
import { decodeFunctionData, type Hex } from "viem";
import { toEvmAddress } from "../lib/rpc.js";
import type { DecodedCall } from "../policy/abis.js";
import { ruleModuleFactoryAbi } from "./abis.js";

export type RuleCalldataDecoder = (target: string, calldata: `0x${string}`) => DecodedCall | undefined;

export function createRuleFactoryDecoder(factory: string): RuleCalldataDecoder {
  const address = toEvmAddress(factory).toLowerCase();
  return (target, calldata) => {
    if (target.toLowerCase() !== address) return undefined;
    let decoded: { functionName: string };
    try {
      decoded = decodeFunctionData({ abi: ruleModuleFactoryAbi, data: calldata }) as typeof decoded;
    } catch {
      return undefined;
    }
    if (decoded.functionName !== "create") return undefined;
    return {
      functionName: "create",
      selector: calldata.slice(0, 10).toLowerCase() as Hex,
      tokens: [],
      amountsIn: [],
      recipients: [],
      contracts: [],
      usesNativeValue: false,
      riskReducing: false,
      isApproval: false,
    };
  };
}
