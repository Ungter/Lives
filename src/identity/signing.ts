// Signed IDENTITY record (PROPOSAL 6.14 "Signed records"): the first message on the agent topic. The operator key signs the canonical
// JSON of the record body (EIP-191 personal_sign over the UTF-8 text, secp256k1), so anyone can recover the signer address offline and
// compare it with the operator account's EVM alias on the mirror node. The key never leaves this process and is never logged.
import { getAddress, recoverMessageAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonicalJson, hashJson } from "../lib/hash.js";
import type { JsonObject } from "../shared/schemas.js";

export const SIGNATURE_SCHEME = "eip191-secp256k1";

export interface IdentityRecordBody {
  kind: "agent_identity";
  version: 1;
  /** Identity key ("agent", "skeptic"). */
  key: string;
  name: string;
  purpose: string;
  network: string;
  chainId: number;
  operatorAccount: string;
  operatorAddress: string;
  uaid: string;
  agentRegistry?: string;
  agentId?: string;
  agentUri: string;
  registrationHash: string;
  policyHash?: string;
  vaultTemplateCodehash?: string;
  hcsTopicId?: string;
  issuedAt: string;
}

export interface SignedIdentityRecord extends IdentityRecordBody {
  signature: { scheme: typeof SIGNATURE_SCHEME; signer: string; value: string };
}

const privateKey = (hex: string): Hex => `0x${hex.replace(/^0x/i, "")}` as Hex;

/** Canonical text that is signed: the record without its signature. */
export const signingText = (body: IdentityRecordBody): string => canonicalJson(body);

export async function signIdentityRecord(privateKeyHex: string, body: IdentityRecordBody): Promise<SignedIdentityRecord> {
  const account = privateKeyToAccount(privateKey(privateKeyHex));
  if (getAddress(account.address) !== getAddress(body.operatorAddress)) throw new Error("the signing key does not belong to operatorAddress");
  const value = await account.signMessage({ message: signingText(body) });
  return { ...body, signature: { scheme: SIGNATURE_SCHEME, signer: getAddress(account.address), value } };
}

export interface VerifyResult {
  ok: boolean;
  signer?: string;
  reason?: string;
}

/**
 * Recovers the signer of a record. `expectedSigner` (the operator's EVM alias, e.g. from the mirror node's account `evm_address`) is
 * checked when given; without it the record only has to be self-consistent (signer == operatorAddress == recovered address).
 */
export async function verifyIdentityRecord(record: unknown, options: { expectedSigner?: string } = {}): Promise<VerifyResult> {
  if (!record || typeof record !== "object") return { ok: false, reason: "not an object" };
  const { signature, ...rest } = record as { signature?: { scheme?: string; signer?: string; value?: string } } & Record<string, unknown>;
  if (!signature || signature.scheme !== SIGNATURE_SCHEME || typeof signature.value !== "string" || typeof signature.signer !== "string") return { ok: false, reason: "missing or unsupported signature" };
  let recovered: string;
  try {
    recovered = getAddress(await recoverMessageAddress({ message: canonicalJson(rest), signature: signature.value as Hex }));
  } catch {
    return { ok: false, reason: "malformed signature" };
  }
  if (recovered !== getAddress(signature.signer)) return { ok: false, signer: recovered, reason: "signature does not match the claimed signer" };
  const operator = typeof rest.operatorAddress === "string" ? getAddress(rest.operatorAddress) : undefined;
  if (operator && operator !== recovered) return { ok: false, signer: recovered, reason: "signer is not the record's operatorAddress" };
  if (options.expectedSigner && getAddress(options.expectedSigner) !== recovered) return { ok: false, signer: recovered, reason: "signer is not the expected operator" };
  return { ok: true, signer: recovered };
}

/** sha256 of the signed record: what the IDENTITY envelope carries as hashes.identity. */
export const identityRecordHash = (record: SignedIdentityRecord): `sha256:${string}` => hashJson(record);

export const toJsonObject = (record: SignedIdentityRecord): JsonObject => JSON.parse(canonicalJson(record)) as JsonObject;
