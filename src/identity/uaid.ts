// HCS-14 Universal Agent ID, `uaid:aid` target (https://hol.org/docs/standards/hcs-14/ , "Hash Generation").
// Implemented here, spec-faithfully and without loading @hashgraphonline/standards-sdk at runtime (its import takes seconds and pulls
// the Hedera SDK); identity.test.ts cross-checks every output against the SDK's own `createUaid`:
//   canonical data = { registry, name, version, protocol, nativeId, skills }; strings trimmed, registry/protocol lowercased,
//   skills sorted ascending and limited to [0-39] or [100+] (40-99 are reserved), serialized as the SDK does ("skills" first, then
//   the other keys alphabetically); id = base58(SHA-384(utf8(canonical JSON)));
//   uaid:aid:{id};uid={uid};registry={registry};proto={protocol};nativeId={nativeId}  (parameter order fixed by the spec).
// The AID is deterministic: the same six inputs always give the same id, and endpoints/topic ids are not hashed.
// uaid:did (an existing sovereign DID) and Hedera DID issuance are documented only (docs/modules.md): they would need a funded
// Hedera transaction (HederaDidIssuer in the SDK) that this module never sends.
import { createHash } from "node:crypto";

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = bytes.length === 0 ? 0n : BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let out = "";
  while (n > 0n) {
    out = BASE58[Number(n % 58n)]! + out;
    n /= 58n;
  }
  return "1".repeat(zeros) + out;
}

export interface CanonicalAgentData {
  registry: string;
  name: string;
  version: string;
  protocol: string;
  nativeId: string;
  skills: number[];
}

export class UaidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UaidError";
  }
}

export interface AgentDataInput {
  registry: string;
  name: string;
  version: string;
  protocol: string;
  nativeId: string;
  skills?: readonly number[];
}

/** Normalises and validates the six canonical fields. */
export function canonicalizeAgentData(input: AgentDataInput): { normalized: CanonicalAgentData; canonicalJson: string } {
  const text = (value: unknown, field: string): string => {
    if (typeof value !== "string" || value.trim().length === 0) throw new UaidError(`HCS-14: ${field} is required`);
    return value.trim();
  };
  const skills = [...(input.skills ?? [])];
  for (const s of skills) {
    if (!Number.isInteger(s) || s < 0 || (s >= 40 && s < 100)) throw new UaidError(`HCS-14: skill ${s} is outside [0-39] and [100+]`);
  }
  skills.sort((a, b) => a - b);
  const normalized: CanonicalAgentData = {
    registry: text(input.registry, "registry").toLowerCase(),
    name: text(input.name, "name"),
    version: text(input.version, "version"),
    protocol: text(input.protocol, "protocol").toLowerCase(),
    nativeId: text(input.nativeId, "nativeId"),
    skills,
  };
  const canonicalJson = JSON.stringify({
    skills: normalized.skills,
    name: normalized.name,
    nativeId: normalized.nativeId,
    protocol: normalized.protocol,
    registry: normalized.registry,
    version: normalized.version,
  });
  return { normalized, canonicalJson };
}

/** base58(SHA-384(canonical JSON)): the `{id}` part of a uaid:aid. */
export function aidHash(input: AgentDataInput): string {
  const { canonicalJson } = canonicalizeAgentData(input);
  return base58Encode(createHash("sha384").update(canonicalJson, "utf8").digest());
}

export interface UaidRouting {
  /** Unique id within the registry; "0" when not applicable. Not hashed. */
  uid?: string;
  /** Optional DNS domain. */
  domain?: string;
}

/** `uaid:aid:{hash};uid=..;registry=..;proto=..;nativeId=..[;domain=..]` (parameter order per the spec). */
export function createUaid(input: AgentDataInput, routing: UaidRouting = {}): string {
  const { normalized } = canonicalizeAgentData(input);
  const params = [`uid=${routing.uid ?? "0"}`, `registry=${normalized.registry}`, `proto=${normalized.protocol}`, `nativeId=${normalized.nativeId}`];
  if (routing.domain) params.push(`domain=${routing.domain}`);
  return `uaid:aid:${aidHash(input)};${params.join(";")}`;
}

export interface ParsedUaid {
  target: "aid" | "did";
  id: string;
  params: Record<string, string>;
}

export function parseUaid(uaid: string): ParsedUaid {
  const m = /^uaid:(aid|did):([^;]+)((?:;[^;=]+=[^;]*)*)$/.exec(uaid);
  if (!m) throw new UaidError(`not a UAID: ${uaid}`);
  const params: Record<string, string> = {};
  for (const part of m[3]!.split(";").filter(Boolean)) {
    const i = part.indexOf("=");
    params[part.slice(0, i)] = part.slice(i + 1);
  }
  return { target: m[1] as "aid" | "did", id: m[2]!, params };
}

/** Recomputes the hash from the canonical inputs: true when `uaid` is the AID of `input` (and its routing parameters agree). */
export function verifyUaid(uaid: string, input: AgentDataInput): boolean {
  let parsed: ParsedUaid;
  try {
    parsed = parseUaid(uaid);
  } catch {
    return false;
  }
  if (parsed.target !== "aid" || parsed.id !== aidHash(input)) return false;
  const { normalized } = canonicalizeAgentData(input);
  return (parsed.params.registry === undefined || parsed.params.registry === normalized.registry) && (parsed.params.nativeId === undefined || parsed.params.nativeId === normalized.nativeId);
}
