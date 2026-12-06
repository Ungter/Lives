// The code hashes a vault owner approves for rule modules, computed from the forge artifacts, and the check that a deployed factory really
// is that code. The owner approves ONE hash (the runtime code of a RuleModule built by that factory); every module the factory makes shares
// it. Modules are full contracts (S4: no EIP-1167 proxies, HSS schedules must be booked from the module's own frame).
//
//   module code          = artifact RuleModule deployedBytecode with its `FACTORY` immutable = the factory address
//   factory code         = artifact RuleModuleFactory deployedBytecode with its `implementation` immutable = the reference module's address
//   module code hash     = keccak256(module code)   (what `extcodehash` returns on the vault, and `factory.moduleCodehash()`)
//   module init code     = artifact RuleModule creation bytecode ++ abi.encode(factory)   (the CREATE2 init code)
//   module address       = CREATE2(factory, salt = keccak256(abi.encode(vault, takeId, nodes, pokeInterval)), keccak256(init code))
//
// The per-take check interval (`pokeInterval`) is storage written by `initialize`, never code: it moves the module's address (salt) but
// neither the module code hash nor the init code hash, so one approval still covers every composition and every interval.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, keccak256, pad, type Address, type Hex } from "viem";
import type { HederaPublicClient } from "../lib/rpc.js";
import { ruleModuleFactoryAbi } from "./abis.js";
import { moduleInitCode, predictImplementationAddress } from "./encode.js";

interface RawArtifact {
  bytecode: { object: Hex };
  deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> };
}

export interface RuleArtifacts {
  /** RuleModule runtime code with zeroed immutables, where the immutables sit (byte offsets), and its creation bytecode. */
  module: { code: Hex; immutables: { start: number; length: number }[]; creation: Hex };
  factory: { code: Hex; immutables: { start: number; length: number }[]; creation: Hex };
}

export class RuleArtifactsMissingError extends Error {
  constructor(path: string) {
    super(`missing ${path}: run npm run contracts:build`);
    this.name = "RuleArtifactsMissingError";
  }
}

function readOne(root: string, file: string, name: string, outDir?: string): RuleArtifacts["module"] {
  const path = join(outDir ?? join(root, "contracts", "out"), file, `${name}.json`);
  if (!existsSync(path)) throw new RuleArtifactsMissingError(path);
  const raw = JSON.parse(readFileSync(path, "utf8")) as RawArtifact;
  const immutables = Object.values(raw.deployedBytecode.immutableReferences ?? {}).flat();
  return { code: raw.deployedBytecode.object, immutables, creation: raw.bytecode.object };
}

/** Which module contract: the S2/S4 `RuleModule` (exits), or the S7 `DeleverageRuleModule` (a HealthFactorBelow trigger deleverages). */
export type RuleVariant = "exit" | "deleverage";
const VARIANT_CONTRACTS: Record<RuleVariant, { module: string; factory: string }> = {
  exit: { module: "RuleModule", factory: "RuleModuleFactory" },
  deleverage: { module: "DeleverageRuleModule", factory: "DeleverageRuleModuleFactory" },
};

export const ruleArtifactsAvailable = (root: string = process.cwd(), variant: RuleVariant = "exit"): boolean => {
  const { module, factory } = VARIANT_CONTRACTS[variant];
  return existsSync(join(root, "contracts", "out", `${module}.sol`, `${module}.json`)) && existsSync(join(root, "contracts", "out", `${factory}.sol`, `${factory}.json`));
};

/** `outDir` reads another forge `out/` (the factory builds in its own project copy); default: `<root>/contracts/out`. */
export function readRuleArtifacts(root: string = process.cwd(), variant: RuleVariant = "exit", outDir?: string): RuleArtifacts {
  const { module, factory } = VARIANT_CONTRACTS[variant];
  return { module: readOne(root, `${module}.sol`, module, outDir), factory: readOne(root, `${factory}.sol`, factory, outDir) };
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
  /** The factory's reference module (built in its constructor, never initialized). */
  implementation: Address;
  /** Code hash of the reference module: equal to `moduleCodehash`. */
  implementationCodehash: Hex;
  /** Code hash of the factory contract itself. */
  factoryCodehash: Hex;
  /** The hash to give `vault.approveRuleTemplate(hash, true)`: covers every module this factory makes. */
  moduleCodehash: Hex;
  /** `keccak256` of the init code the factory CREATE2s (feeds `predictModuleAddress`). */
  initCodeHash: Hex;
}

/** Runtime code of a module made by `factory` (the artifact with its FACTORY immutable filled in). */
export const moduleRuntimeCode = (artifacts: RuleArtifacts, factory: Address | string): Hex => fillImmutables(artifacts.module.code, artifacts.module.immutables, getAddress(factory));

/** The code hash the vault sees for every module of `factory`. */
export const moduleCodehash = (artifacts: RuleArtifacts, factory: Address | string): Hex => keccak256(moduleRuntimeCode(artifacts, factory));

/** `keccak256` of the CREATE2 init code of a module of `factory`. */
export const moduleInitCodeHash = (artifacts: RuleArtifacts, factory: Address | string): Hex => keccak256(moduleInitCode(artifacts.module.creation, getAddress(factory)));

/**
 * The hashes for a factory at `factory`. `implementation` defaults to the address a constructor-created contract gets under the standard
 * EVM rule (nonce 1); pass the value read from `factory.implementation()` on a network where that may differ (Hedera **[verify]**).
 */
export function approvedRuleHashes(input: { factory: Address | string; implementation?: Address | string; artifacts?: RuleArtifacts; root?: string }): ApprovedRuleHashes {
  const factory = getAddress(input.factory);
  const implementation = getAddress(input.implementation ?? predictImplementationAddress(factory));
  const artifacts = input.artifacts ?? readRuleArtifacts(input.root);
  const codehash = moduleCodehash(artifacts, factory);
  return {
    factory,
    implementation,
    implementationCodehash: codehash,
    factoryCodehash: keccak256(fillImmutables(artifacts.factory.code, artifacts.factory.immutables, implementation)),
    moduleCodehash: codehash,
    initCodeHash: moduleInitCodeHash(artifacts, factory),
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
  if (!implementationCode || implementationCode === "0x") problems.push(`no contract at the reference module ${implementation}`);
  else if (keccak256(implementationCode) !== hashes.implementationCodehash) problems.push("the reference module's code differs from the forge artifact (or its FACTORY is not this factory)");
  const reported = await rpc.readContract({ address, abi: ruleModuleFactoryAbi, functionName: "moduleCodehash" });
  if (reported !== hashes.moduleCodehash) problems.push(`factory.moduleCodehash() is ${reported}, expected ${hashes.moduleCodehash}`);
  return { ok: problems.length === 0, problems, hashes };
}
