// Canonical JSON and sha256 hashing used for HCS envelopes, thesis/plan/graph hashes and policy hashes.
import { createHash } from "node:crypto";

/**
 * Deterministic JSON: object keys sorted by UTF-16 code units, no whitespace, `undefined` object
 * properties dropped, `undefined` array entries become null (like JSON.stringify).
 * Throws on values JSON cannot represent (NaN, Infinity, bigint, function, symbol, cycles).
 */
export function canonicalJson(value: unknown): string {
  return encode(value, new Set<object>());
}

function encode(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "undefined":
      throw new TypeError("canonicalJson: undefined at top level");
    case "bigint":
      throw new TypeError("canonicalJson: bigint is not JSON; convert to a string first");
    case "function":
    case "symbol":
      throw new TypeError(`canonicalJson: ${typeof value} is not JSON`);
    default:
      break;
  }
  const obj = value as object;
  if (seen.has(obj)) throw new TypeError("canonicalJson: cyclic structure");
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return `[${obj.map((item) => (item === undefined ? "null" : encode(item, seen))).join(",")}]`;
    }
    if (obj instanceof Date) return JSON.stringify(obj.toISOString());
    const toJson = (obj as { toJSON?: () => unknown }).toJSON;
    if (typeof toJson === "function") return encode(toJson.call(obj), seen);
    const record = obj as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${encode(item, seen)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** "sha256:<hex>" over the canonical JSON of `value`. */
export function hashJson(value: unknown): `sha256:${string}` {
  return `sha256:${sha256Hex(canonicalJson(value))}`;
}

/** "sha256:<hex>" over raw bytes or a string (e.g. an audit report file). */
export function hashBytes(data: string | Uint8Array): `sha256:${string}` {
  return `sha256:${sha256Hex(data)}`;
}
