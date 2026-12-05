// Reads a Hedera key from the mirror node and decides how many of a schedule's signatures satisfy it (N8). Pure.
//
// The mirror node returns simple keys as { _type: "ED25519" | "ECDSA_SECP256K1", key: <hex> } and key lists / threshold keys as
// { _type: "ProtobufEncoded", key: <hex of the protobuf Key> }. Schedule signatures are { public_key_prefix: <base64>, type, signature }.
import type { KeyList, PublicKey } from "@hiero-ledger/sdk";
import { rawKeyHex } from "./keys.js";

export type KeyNode =
  | { kind: "key"; type: "ED25519" | "ECDSA_SECP256K1"; raw: string }
  | { kind: "list"; threshold: number; children: KeyNode[] };

export class KeyDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyDecodeError";
  }
}

// --- minimal protobuf reader (proto3 wire format: varint and length-delimited fields are all a Key needs) ---

interface Field {
  no: number;
  wire: number;
  value: Uint8Array | number;
}

function readVarint(buf: Uint8Array, at: number): [number, number] {
  let result = 0;
  let shift = 0;
  let i = at;
  for (;;) {
    if (i >= buf.length) throw new KeyDecodeError("truncated varint");
    const byte = buf[i++]!;
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [result, i];
    shift += 7;
    if (shift > 35) throw new KeyDecodeError("varint too long");
  }
}

function fieldsOf(buf: Uint8Array): Field[] {
  const out: Field[] = [];
  let i = 0;
  while (i < buf.length) {
    const [tag, afterTag] = readVarint(buf, i);
    i = afterTag;
    const no = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      const [v, next] = readVarint(buf, i);
      out.push({ no, wire, value: v });
      i = next;
    } else if (wire === 2) {
      const [len, next] = readVarint(buf, i);
      if (next + len > buf.length) throw new KeyDecodeError("truncated field");
      out.push({ no, wire, value: buf.subarray(next, next + len) });
      i = next + len;
    } else {
      throw new KeyDecodeError(`unsupported protobuf wire type ${wire}`);
    }
  }
  return out;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const bytes = (f: Field): Uint8Array => f.value as Uint8Array;

/** Key { ed25519 = 2; thresholdKey = 5 { threshold = 1; keys = 2 (KeyList) }; keyList = 6 { keys = 1 (repeated Key) }; ECDSA_secp256k1 = 7 }. */
export function decodeKeyProtobuf(buf: Uint8Array): KeyNode {
  const fields = fieldsOf(buf);
  const one = fields[0];
  if (!one || one.wire !== 2) throw new KeyDecodeError("empty key");
  switch (one.no) {
    case 2:
      return { kind: "key", type: "ED25519", raw: hex(bytes(one)) };
    case 7:
      return { kind: "key", type: "ECDSA_SECP256K1", raw: hex(bytes(one)) };
    case 6:
      return { kind: "list", threshold: 0, children: listChildren(bytes(one)) };
    case 5: {
      const inner = fieldsOf(bytes(one));
      const threshold = inner.find((f) => f.no === 1 && f.wire === 0)?.value;
      const list = inner.find((f) => f.no === 2 && f.wire === 2);
      if (typeof threshold !== "number") throw new KeyDecodeError("threshold key without a threshold");
      return { kind: "list", threshold, children: list ? listChildren(bytes(list)) : [] };
    }
    default:
      throw new KeyDecodeError(`unsupported key type (field ${one.no})`);
  }
}

function listChildren(buf: Uint8Array): KeyNode[] {
  return fieldsOf(buf)
    .filter((f) => f.no === 1 && f.wire === 2)
    .map((f) => decodeKeyProtobuf(bytes(f)));
}

/** A plain KeyList (no threshold) needs every key. */
function normalize(node: KeyNode): KeyNode {
  if (node.kind === "key") return node;
  const children = node.children.map(normalize);
  return { kind: "list", threshold: node.threshold === 0 ? children.length : node.threshold, children };
}

/** The `key` object of a mirror account. */
export function keyNodeFromMirror(key: { _type: string; key: string } | null | undefined): KeyNode {
  if (!key) throw new KeyDecodeError("the account has no key");
  const raw = key.key.replace(/^0x/i, "");
  if (key._type === "ED25519") return { kind: "key", type: "ED25519", raw: raw.toLowerCase() };
  if (key._type === "ECDSA_SECP256K1") return { kind: "key", type: "ECDSA_SECP256K1", raw: raw.toLowerCase() };
  if (key._type === "ProtobufEncoded") return normalize(decodeKeyProtobuf(Uint8Array.from(Buffer.from(raw, "hex"))));
  throw new KeyDecodeError(`unsupported mirror key type ${key._type}`);
}

export function keyNodeFromKeyList(list: KeyList): KeyNode {
  const children = list.toArray().map((k): KeyNode => {
    const maybeList = k as unknown as KeyList;
    if (typeof (maybeList as { toArray?: unknown }).toArray === "function") return keyNodeFromKeyList(maybeList);
    const pub = k as unknown as PublicKey;
    // The DER prefix of an ED25519 public key carries the curve OID 1.3.101.112 (2b6570).
    return { kind: "key", type: pub.toStringDer().includes("2b6570") ? "ED25519" : "ECDSA_SECP256K1", raw: rawKeyHex(pub) };
  });
  return { kind: "list", threshold: list.threshold ?? children.length, children };
}

/** Whether the account is a threshold owner: a key list with more than one key. */
export const isThresholdKey = (node: KeyNode): node is Extract<KeyNode, { kind: "list" }> => node.kind === "list" && node.children.length > 1;

export interface SignatureEntry {
  public_key_prefix?: string | undefined;
}

export interface SignatureStatus {
  /** Signatures the key needs (the top-level threshold). */
  required: number;
  /** Top-level keys. */
  total: number;
  /** Top-level children satisfied by the signatures so far. */
  collected: number;
  /** Raw public keys (hex) that signed (leaf keys, any depth). */
  signed: string[];
  /** Raw public keys (hex) of top-level key children that have not signed. */
  pending: string[];
  satisfied: boolean;
}

const prefixes = (signatures: readonly SignatureEntry[]): Uint8Array[] =>
  signatures.flatMap((s) => (s.public_key_prefix ? [Uint8Array.from(Buffer.from(s.public_key_prefix, "base64"))] : [])).filter((p) => p.length > 0);

function leafSigned(raw: string, sigs: readonly Uint8Array[]): boolean {
  const key = Buffer.from(raw, "hex");
  return sigs.some((p) => p.length <= key.length && Buffer.from(p).equals(key.subarray(0, p.length)));
}

function satisfied(node: KeyNode, sigs: readonly Uint8Array[]): boolean {
  if (node.kind === "key") return leafSigned(node.raw, sigs);
  return node.children.filter((c) => satisfied(c, sigs)).length >= node.threshold;
}

function leaves(node: KeyNode): string[] {
  return node.kind === "key" ? [node.raw] : node.children.flatMap(leaves);
}

/** Counts how many of the key's required signatures the schedule's signature entries provide. */
export function signatureStatus(node: KeyNode, signatures: readonly SignatureEntry[]): SignatureStatus {
  const sigs = prefixes(signatures);
  const top: Extract<KeyNode, { kind: "list" }> = node.kind === "list" ? node : { kind: "list", threshold: 1, children: [node] };
  const done = top.children.filter((c) => satisfied(c, sigs));
  const doneSet = new Set(done);
  return {
    required: top.threshold,
    total: top.children.length,
    collected: done.length,
    signed: leaves(top).filter((raw) => leafSigned(raw, sigs)),
    pending: top.children.filter((c) => !doneSet.has(c) && c.kind === "key").map((c) => (c as { raw: string }).raw),
    satisfied: done.length >= top.threshold,
  };
}
