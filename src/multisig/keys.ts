// Threshold keys for vault owners (N8, PROPOSAL 6.7): a Hedera KeyList with a threshold ("t of n"). Pure: parsing and validation only.
import { KeyList, PublicKey } from "@hiero-ledger/sdk";

/** Keys a threshold owner may hold. Hedera allows more, but every signer must be coordinated for each schedule: keep it humane. */
export const MAX_THRESHOLD_KEYS = 10;

export class ThresholdKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ThresholdKeyError";
  }
}

export interface ThresholdKey {
  keyList: KeyList;
  keys: PublicKey[];
  threshold: number;
  /** Raw public key bytes as hex, one per key, in list order. */
  rawKeys: string[];
  /** Human warnings (1-of-n has no second factor; n-of-n loses the vault if one key is lost). */
  warnings: string[];
}

/** `ecdsa:<hex>` / `ed25519:<hex>` pick the curve explicitly; a bare value is a DER-encoded key (or a raw 32-byte ED25519 key). */
export function parsePublicKey(text: string): PublicKey {
  const value = text.trim().replace(/^0x/i, "");
  try {
    const m = /^(ecdsa|ed25519):(.+)$/i.exec(value);
    if (m) return m[1]!.toLowerCase() === "ecdsa" ? PublicKey.fromStringECDSA(m[2]!.replace(/^0x/i, "")) : PublicKey.fromStringED25519(m[2]!.replace(/^0x/i, ""));
    return PublicKey.fromString(value);
  } catch (err) {
    throw new ThresholdKeyError(`not a public key: "${text.slice(0, 24)}${text.length > 24 ? "..." : ""}" (${err instanceof Error ? err.message : String(err)})`);
  }
}

export const rawKeyHex = (key: PublicKey): string => Buffer.from(key.toBytesRaw()).toString("hex");

/** Builds the KeyList. 2 <= n <= MAX_THRESHOLD_KEYS distinct keys and 1 <= threshold <= n. */
export function buildThresholdKey(threshold: number, keys: readonly (string | PublicKey)[]): ThresholdKey {
  if (!Number.isInteger(threshold)) throw new ThresholdKeyError(`threshold must be an integer, got ${threshold}`);
  const parsed = keys.map((k) => (typeof k === "string" ? parsePublicKey(k) : k));
  if (parsed.length < 2) throw new ThresholdKeyError(`a threshold owner needs at least 2 keys, got ${parsed.length}`);
  if (parsed.length > MAX_THRESHOLD_KEYS) throw new ThresholdKeyError(`at most ${MAX_THRESHOLD_KEYS} keys are supported, got ${parsed.length}`);
  if (threshold < 1 || threshold > parsed.length) throw new ThresholdKeyError(`threshold must be between 1 and ${parsed.length}, got ${threshold}`);
  const rawKeys = parsed.map(rawKeyHex);
  const seen = new Set<string>();
  for (const raw of rawKeys) {
    if (seen.has(raw)) throw new ThresholdKeyError(`duplicate public key ${raw.slice(0, 16)}...: one holder would count twice`);
    seen.add(raw);
  }
  const warnings: string[] = [];
  if (threshold === 1) warnings.push("threshold 1: any single key holder can approve owner actions");
  if (threshold === parsed.length) warnings.push(`threshold ${threshold} of ${parsed.length}: losing one key locks the vault (no recovery)`);
  return { keyList: new KeyList(parsed, threshold), keys: parsed, threshold, rawKeys, warnings };
}
