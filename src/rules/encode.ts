// Encoders for rule modules (PROPOSAL 6.8): factory calls, module init, poke, arm, the module init code and the CREATE2 address a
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

/** A module's self-check interval in seconds, checked against RuleSchedule's MIN_POKE_INTERVAL..MAX_POKE_INTERVAL (the factory reverts outside). */
export function checkPokeInterval(seconds: number): number {
  if (!Number.isInteger(seconds) || seconds < CHECK_INTERVAL_MIN_SEC || seconds > CHECK_INTERVAL_MAX_SEC) {
    throw new RangeError(`check interval ${seconds}s outside ${CHECK_INTERVAL_MIN_SEC}..${CHECK_INTERVAL_MAX_SEC} s`);
  }
  return seconds;
}

import type { RuleNode } from "./spec.js";
import { CHECK_INTERVAL_MAX_SEC, CHECK_INTERVAL_MIN_SEC } from "../shared/schemas.js";

export { encodeRegisterRule } from "../vault/encode.js";

export const nodeArg = (n: RuleNode) => ({ ...n, source: getAddress(n.source), secondary: getAddress(n.secondary) });

/** `factory.create(vault, takeId, nodes, pokeInterval)`: the module checks itself every `pokeInterval` seconds (part of its identity). */
export const encodeCreateModule = (vault: Address, takeId: Hex, nodes: readonly RuleNode[], pokeInterval: number): Hex =>
  encodeFunctionData({ abi: ruleModuleFactoryAbi, functionName: "create", args: [getAddress(vault), takeId, nodes.map(nodeArg), checkPokeInterval(pokeInterval)] });

export const encodeInitialize = (vault: Address, takeId: Hex, nodes: readonly RuleNode[], pokeInterval: number): Hex =>
  encodeFunctionData({ abi: ruleModuleAbi, functionName: "initialize", args: [getAddress(vault), takeId, nodes.map(nodeArg), checkPokeInterval(pokeInterval)] });

export const encodePoke = (): Hex => encodeFunctionData({ abi: ruleModuleAbi, functionName: "poke" });

/** `keccak256(abi.encode(vault, takeId, nodes, pokeInterval))`: the on-chain `paramsHash` and the CREATE2 salt. */
export function ruleParamsHash(vault: Address, takeId: Hex, nodes: readonly RuleNode[], pokeInterval: number): Hex {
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
        { type: "uint32" },
      ],
      [getAddress(vault), takeId, nodes.map(nodeArg), checkPokeInterval(pokeInterval)],
    ),
  );
}

/** `arm()` and `reclaim()` of the module's self-scheduling (S4): permissionless calls, the first books a missed wake-up. */
export const encodeArm = (): Hex => encodeFunctionData({ abi: ruleModuleAbi, functionName: "arm" });
export const encodeReclaim = (): Hex => encodeFunctionData({ abi: ruleModuleAbi, functionName: "reclaim" });

/**
 * The init code the factory CREATE2s for every module: the RuleModule creation bytecode (forge artifact) followed by the ABI-encoded
 * constructor argument, the factory address. Modules are full contracts, not EIP-1167 proxies (S4: HSS schedules must be booked from the
 * module's own frame), so the code hash to approve on a vault is the runtime code of one of them, read from the factory
 * (`moduleCodehash()`) or computed from the artifact (`moduleCodehash` in artifacts.ts).
 */
export const moduleInitCode = (creationBytecode: Hex, factory: Address): Hex =>
  concatHex([creationBytecode, encodeAbiParameters([{ type: "address" }], [getAddress(factory)])]);

export interface PredictInput {
  factory: Address;
  /** `keccak256(moduleInitCode(...))`: from the forge artifact (artifacts.ts) or implied by `factory.predict`. */
  initCodeHash: Hex;
  vault: Address;
  takeId: Hex;
  nodes: readonly RuleNode[];
  /** Seconds between the module's self-checks (CHECK_INTERVAL_MIN_SEC..CHECK_INTERVAL_MAX_SEC); part of the salt. */
  pokeInterval: number;
}

/** Where `factory.create(vault, takeId, nodes, pokeInterval)` deploys the module (CREATE2, salt = paramsHash). */
export function predictModuleAddress(input: PredictInput): Address {
  return getCreate2Address({
    from: getAddress(input.factory),
    salt: ruleParamsHash(input.vault, input.takeId, input.nodes, input.pokeInterval),
    bytecodeHash: input.initCodeHash,
  });
}

/**
 * The reference module a factory creates in its constructor (its first CREATE, nonce 1). Standard EVM rule; whether Hedera derives the same
 * address for a contract-created contract is a **[verify]** item, so deployments read `factory.implementation()` instead.
 */
export const predictImplementationAddress = (factory: Address): Address => getContractAddress({ from: getAddress(factory), nonce: 1n });
