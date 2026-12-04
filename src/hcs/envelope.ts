// HCS message envelope (PROPOSAL 6.12): { v:1, type, takeId?, ts, refs?, hashes?, body }.
// Serialized as canonical JSON so anyone can recompute a message's hash from the mirror node.
import { canonicalJson, hashJson } from "../lib/hash.js";
import {
  HcsEnvelopeSchema,
  type HcsEnvelope,
  type HcsMessageType,
  type HcsRefs,
  type JsonObject,
  type Sha256,
} from "../shared/schemas.js";

/** HCS carries 1,024 bytes per chunk and the SDK sends at most 20 chunks by default. */
export const HCS_CHUNK_BYTES = 1024;
export const HCS_MAX_CHUNKS = 20;
export const HCS_MAX_MESSAGE_BYTES = HCS_CHUNK_BYTES * HCS_MAX_CHUNKS;

export class EnvelopeTooLargeError extends Error {
  readonly bytes: number;
  constructor(bytes: number) {
    super(
      `HCS envelope is ${bytes} bytes (limit ${HCS_MAX_MESSAGE_BYTES}); store the payload off-chain and publish its hash and URI instead`,
    );
    this.name = "EnvelopeTooLargeError";
    this.bytes = bytes;
  }
}

export interface BuildEnvelopeInput {
  type: HcsMessageType;
  takeId?: string;
  refs?: HcsRefs;
  /** Pre-computed hashes ("sha256:<hex>"). */
  hashes?: Record<string, Sha256>;
  /** Objects to hash into `hashes` under the same names, e.g. { thesis, plan, graph }. */
  hashOf?: Record<string, unknown>;
  body?: JsonObject;
  /** Defaults to now. */
  ts?: Date | string | number;
}

/** Builds and validates an envelope. Throws ZodError on invalid fields and on a name present in both hashes and hashOf. */
export function buildEnvelope(input: BuildEnvelopeInput): HcsEnvelope {
  const hashes: Record<string, Sha256> = { ...(input.hashes ?? {}) };
  for (const [name, value] of Object.entries(input.hashOf ?? {})) {
    if (name in hashes) throw new Error(`hash "${name}" is given both precomputed and in hashOf`);
    hashes[name] = hashJson(value);
  }
  const ts = input.ts === undefined ? new Date() : new Date(input.ts);
  if (Number.isNaN(ts.getTime())) throw new RangeError("invalid envelope timestamp");
  const candidate: Record<string, unknown> = { v: 1, type: input.type, ts: ts.toISOString(), body: input.body ?? {} };
  if (input.takeId !== undefined) candidate.takeId = input.takeId;
  if (input.refs !== undefined) candidate.refs = input.refs;
  if (Object.keys(hashes).length > 0) candidate.hashes = hashes;
  return HcsEnvelopeSchema.parse(candidate);
}

/** Canonical JSON text that is submitted to HCS. */
export function serializeEnvelope(envelope: HcsEnvelope): string {
  const text = canonicalJson(HcsEnvelopeSchema.parse(envelope));
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > HCS_MAX_MESSAGE_BYTES) throw new EnvelopeTooLargeError(bytes);
  return text;
}

/** sha256 over the canonical envelope: what hcs_messages.hash stores. */
export function envelopeHash(envelope: HcsEnvelope): Sha256 {
  return hashJson(envelope);
}

/** Number of HCS chunks the message needs. */
export function chunkCount(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / HCS_CHUNK_BYTES));
}

/** Parses a message text into an envelope; undefined when it is not a valid v1 envelope. */
export function parseEnvelope(text: string): HcsEnvelope | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = HcsEnvelopeSchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** True when every name in `objects` hashes to the value recorded in the envelope. */
export function verifyHashes(envelope: HcsEnvelope, objects: Record<string, unknown>): { ok: boolean; mismatched: string[] } {
  const mismatched = Object.entries(objects)
    .filter(([name, value]) => envelope.hashes?.[name] !== hashJson(value))
    .map(([name]) => name);
  return { ok: mismatched.length === 0, mismatched };
}
