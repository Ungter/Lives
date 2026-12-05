// The code hashes a vault owner approves for rule modules, computed from the forge artifacts, and the check that a deployed factory really
// is that code. The owner approves ONE hash (the EIP-1167 clone of the audited implementation); everything made by that factory shares it.
//
//   implementation code  = artifact RuleModule deployedBytecode with its `FACTORY` immutable = the factory address
//   factory code         = artifact RuleModuleFactory deployedBytecode with its `implementation` immutable = the implementation address
//   clone code hash      = keccak256(0x363d3d373d3d3d363d73 ++ implementation ++ 0x5af43d82803e903d91602b57fd5bf3)
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, keccak256, pad, type Address, type Hex } from "viem";
import type { HederaPublicClient } from "../lib/rpc.js";
import { ruleModuleFactoryAbi } from "./abis.js";
import { cloneCodehash, predictImplementationAddress } from "./encode.js";

interface RawArtifact {
  deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> };
}

export interface RuleArtifacts {
  /** RuleModule runtime code with zeroed immutables, and where the immutables sit (byte offsets). */
  module: { code: Hex; immutables: { start: number; length: number }[] };
  factory: { code: Hex; immutables: { start: number; length: number }[] };
}

export class RuleArtifactsMissingError extends Error {
  constructor(path: string) {
    super(`missing ${path}: run npm run contracts:build`);
    this.name = "RuleArtifactsMissingError";
  }
}

function readOne(root: string, file: string, name: string): RuleArtifacts["module"] {
  const path = join(root, "contracts", "out", file, `${name}.json`);
  if (!existsSync(path)) throw new RuleArtifactsMissingError(path);
  const raw = JSON.parse(readFileSync(path, "utf8")) as RawArtifact;
  const immutables = Object.values(raw.deployedBytecode.immutableReferences ?? {}).flat();
  return { code: raw.deployedBytecode.object, immutables };
}

export const ruleArtifactsAvailable = (root: string = process.cwd()): boolean =>
  existsSync(join(root, "contracts", "out", "RuleModule.sol", "RuleModule.json")) && existsSync(join(root, "contracts", "out", "RuleModuleFactory.sol", "RuleModuleFactory.json"));

export function readRuleArtifacts(root: string = process.cwd()): RuleArtifacts {
  return { module: readOne(root, "RuleModule.sol", "RuleModule"), factory: readOne(root, "RuleModuleFactory.sol", "RuleModuleFactory") };
}

/** Runtime code with every immutable slot (a 32-byte word) set to `address`. */
export function fillImmutables(code: Hex, immutables: readonly { start: number; length: number }[], address: Address): Hex {
  const bytes = Buffer.from(code.slice(2), "hex");
  const word = Buffer.from(pad(getAddress(address).toLowerCase() as Hex, { size: 32 }).slice(2), "hex");
  for (const { start, length } of immutables) {
    if (length !== 32 || start + length > bytes.length) throw new Error(`unexpected immutable slot at ${start} (${length} bytes)`);
    word.copy(bytes, start);
  }
  return `0x${bytes.toString("hex")}`;
}

export interface ApprovedRuleHashes {
  factory: Address;
  implementation: Address;
  /** Code hash of the RuleModule implementation the clones delegate to. */
  implementationCodehash: Hex;
  /** Code hash of the factory contract itself. */
  factoryCodehash: Hex;
  /** The hash to give `vault.approveRuleTemplate(hash, true)`: covers every module this factory makes. */
  cloneCodehash: Hex;
}

/**
 * The hashes for a factory at `factory`. `implementation` defaults to the address a constructor-created contract gets under the standard
 * EVM rule (nonce 1); pass the value read from `factory.implementation()` on a network where that may differ (Hedera **[verify]**).
 */
export function approvedRuleHashes(input: { factory: Address | string; implementation?: Address | string; artifacts?: RuleArtifacts; root?: string }): ApprovedRuleHashes {
  const factory = getAddress(input.factory);
  const implementation = getAddress(input.implementation ?? predictImplementationAddress(factory));
  const artifacts = input.artifacts ?? readRuleArtifacts(input.root);
  return {
    factory,
    implementation,
    implementationCodehash: keccak256(fillImmutables(artifacts.module.code, artifacts.module.immutables, factory)),
    factoryCodehash: keccak256(fillImmutables(artifacts.factory.code, artifacts.factory.immutables, implementation)),
    cloneCodehash: cloneCodehash(implementation),
  };
}

export interface FactoryVerification {
  ok: boolean;
  problems: string[];
  hashes?: ApprovedRuleHashes;
}

/**
 * Reads a deployed factory and its implementation and checks both against the forge artifacts and the factory's own `cloneCodehash()`.
 * Read-only (eth_getCode, eth_call). Run it before approving the hash on a vault.
 */
export async function verifyRuleFactory(rpc: Pick<HederaPublicClient, "getCode" | "readContract">, factory: Address | string, options: { artifacts?: RuleArtifacts; root?: string } = {}): Promise<FactoryVerification> {
  const problems: string[] = [];
  const address = getAddress(factory);
  const factoryCode = await rpc.getCode({ address });
  if (!factoryCode || factoryCode === "0x") return { ok: false, problems: [`no contract at ${address}`] };
  const implementation = getAddress(await rpc.readContract({ address, abi: ruleModuleFactoryAbi, functionName: "implementation" }));
  const hashes = approvedRuleHashes({ factory: address, implementation, ...(options.artifacts ? { artifacts: options.artifacts } : {}), ...(options.root ? { root: options.root } : {}) });
  if (keccak256(factoryCode) !== hashes.factoryCodehash) problems.push("the factory's code differs from the forge artifact");
  const implementationCode = await rpc.getCode({ address: implementation });
  if (!implementationCode || implementationCode === "0x") problems.push(`no contract at the implementation ${implementation}`);
  else if (keccak256(implementationCode) !== hashes.implementationCodehash) problems.push("the implementation's code differs from the forge artifact (or its FACTORY is not this factory)");
  const reported = await rpc.readContract({ address, abi: ruleModuleFactoryAbi, functionName: "cloneCodehash" });
  if (reported !== hashes.cloneCodehash) problems.push(`factory.cloneCodehash() is ${reported}, expected ${hashes.cloneCodehash}`);
  return { ok: problems.length === 0, problems, hashes };
}
