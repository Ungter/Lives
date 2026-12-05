// Encoders for rule modules (PROPOSAL 6.8): clone factory calls, module init, poke, the EIP-1167 clone code and the CREATE2 address a
// composition will get. Pure: nothing here sends. `registerRule` on the vault is `encodeRegisterRule` in ../vault/encode.ts.
import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  getCreate2Address,
  keccak256,
  type Address,
  type Hex,
} from "viem";
import { ruleModuleAbi, ruleModuleFactoryAbi } from "./abis.js";
import type { RuleNode } from "./spec.js";

export { encodeRegisterRule } from "../vault/encode.js";

/** EIP-1167 init code prefix (copies the 45-byte runtime and returns it), the runtime head and tail around the implementation address. */
const CLONE_INIT = "0x3d602d80600a3d3981f3" as const;
const CLONE_HEAD = "0x363d3d373d3d3d363d73" as const;
const CLONE_TAIL = "0x5af43d82803e903d91602b57fd5bf3" as const;

const nodeArg = (n: RuleNode) => ({ ...n, source: getAddress(n.source), secondary: getAddress(n.secondary) });

export const encodeCreateModule = (vault: Address, takeId: Hex, nodes: readonly RuleNode[]): Hex =>
  encodeFunctionData({ abi: ruleModuleFactoryAbi, functionName: "create", args: [getAddress(vault), takeId, nodes.map(nodeArg)] });

export const encodeInitialize = (vault: Address, takeId: Hex, nodes: readonly RuleNode[]): Hex =>
  encodeFunctionData({ abi: ruleModuleAbi, functionName: "initialize", args: [getAddress(vault), takeId, nodes.map(nodeArg)] });

export const encodePoke = (): Hex => encodeFunctionData({ abi: ruleModuleAbi, functionName: "poke" });

/** `keccak256(abi.encode(vault, takeId, nodes))`: the on-chain `paramsHash` and the CREATE2 salt. */
export function ruleParamsHash(vault: Address, takeId: Hex, nodes: readonly RuleNode[]): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "bytes32" },
        {
          type: "tuple[]",
          components: [
            { name: "kind", type: "uint8" },
            { name: "op", type: "uint8" },
            { name: "feedDecimals", type: "uint8" },
            { name: "secondaryDecimals", type: "uint8" },
            { name: "maxDeviationBps", type: "uint16" },
            { name: "maxStaleness", type: "uint32" },
            { name: "childMask", type: "uint16" },
            { name: "source", type: "address" },
            { name: "secondary", type: "address" },
            { name: "level", type: "uint256" },
          ],
        },
      ],
      [getAddress(vault), takeId, nodes.map(nodeArg)],
    ),
  );
}

/** The 45-byte runtime code every clone of `implementation` has (what `extcodehash` hashes on the vault). */
export const cloneRuntimeCode = (implementation: Address): Hex => concatHex([CLONE_HEAD, getAddress(implementation).toLowerCase() as Hex, CLONE_TAIL]);

/** The init code the factory CREATE2s. */
export const cloneCreationCode = (implementation: Address): Hex => concatHex([CLONE_INIT, cloneRuntimeCode(implementation)]);

/**
 * The code hash to approve on a vault (`approveRuleTemplate`): identical for every composition cloned from `implementation`, different for
 * any other contract (the implementation address is inside the hashed code).
 */
export const cloneCodehash = (implementation: Address): Hex => keccak256(cloneRuntimeCode(implementation));

export interface PredictInput {
  factory: Address;
  implementation: Address;
  vault: Address;
  takeId: Hex;
  nodes: readonly RuleNode[];
}

/** Where `factory.create(vault, takeId, nodes)` deploys the module (CREATE2, salt = paramsHash). */
export function predictModuleAddress(input: PredictInput): Address {
  return getCreate2Address({
    from: getAddress(input.factory),
    salt: ruleParamsHash(input.vault, input.takeId, input.nodes),
    bytecodeHash: keccak256(cloneCreationCode(input.implementation)),
  });
}

/**
 * The implementation a factory creates in its constructor (its first CREATE, nonce 1). Standard EVM rule; whether Hedera derives the same
 * address for a contract-created contract is a **[verify]** item, so deployments read `factory.implementation()` instead.
 */
export const predictImplementationAddress = (factory: Address): Address => getContractAddress({ from: getAddress(factory), nonce: 1n });
