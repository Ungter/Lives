// Hedera wallet message signatures (HIP-820 `hedera_signMessage`): wallets sign `"\x19Hedera Signed Message:\n" + len + message` and
// return a protobuf SignatureMap (base64). Shared by the X handle binding (src/xbot/binding.ts) and the tokenized-stock jurisdiction
// attestation (src/stocks/eligibility.ts); both check the signature against the account key the mirror node reports.
import { PublicKey } from "@hiero-ledger/sdk";

export const HEDERA_MESSAGE_PREFIX = "\x19Hedera Signed Message:\n";

/** An account key as the mirror node returns it (`/api/v1/accounts/{id}` -> key). */
export interface AccountKey {
  _type: string;
  key: string;
}

/** The account key is not a single ECDSA secp256k1 or ED25519 key (a KeyList, threshold key or contract key). */
export class UnsupportedAccountKeyError extends Error {
  readonly keyType: string;
  constructor(keyType: string) {
    super(`account key type ${keyType} cannot be verified yet (single ECDSA or ED25519 keys only)`);
    this.name = "UnsupportedAccountKeyError";
    this.keyType = keyType;
  }
}

/** Reads the protobuf-encoded `SignatureMap` wallets return (sigPair field 1; ed25519 = field 3, ECDSA secp256k1 = field 6). */
export function signaturesFromMap(buf: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const readVarint = (b: Uint8Array, pos: number): [number, number] => {
    let result = 0;
    let shift = 0;
    for (; pos < b.length; pos++) {
      const byte = b[pos] as number;
      result += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if ((byte & 0x80) === 0) return [result, pos + 1];
    }
    throw new Error("truncated varint");
  };
  const fields = (b: Uint8Array): { field: number; data: Uint8Array }[] => {
    const list: { field: number; data: Uint8Array }[] = [];
    let pos = 0;
    while (pos < b.length) {
      let tag: number;
      [tag, pos] = readVarint(b, pos);
      const wire = tag & 7;
      if (wire !== 2) throw new Error("unsupported wire type");
      let len: number;
      [len, pos] = readVarint(b, pos);
      if (pos + len > b.length) throw new Error("truncated field");
      list.push({ field: tag >> 3, data: b.subarray(pos, pos + len) });
      pos += len;
    }
    return list;
  };
  try {
    for (const pair of fields(buf).filter((f) => f.field === 1)) {
      for (const f of fields(pair.data)) if (f.field === 3 || f.field === 6) out.push(f.data);
    }
  } catch {
    return [];
  }
  return out;
}

/** Candidate raw signatures in a client-supplied string: hex or base64 of the raw signature, or of a SignatureMap. */
export function signatureCandidates(input: string): Uint8Array[] {
  const text = input.trim().replace(/^0x/i, "");
  const out: Uint8Array[] = [];
  if (/^[0-9a-f]+$/i.test(text) && text.length % 2 === 0) {
    const bytes = Buffer.from(text, "hex");
    out.push(bytes, ...(bytes.length > 66 ? signaturesFromMap(bytes) : []));
  } else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
    const bytes = Buffer.from(text, "base64");
    out.push(bytes, ...(bytes.length > 66 ? signaturesFromMap(bytes) : []));
  }
  return out.filter((s) => s.length === 64);
}

/** The bytes a HIP-820 wallet signs for `message`. */
export function hederaPrefixedMessage(message: string): Buffer {
  const raw = Buffer.from(message, "utf8");
  return Buffer.concat([Buffer.from(`${HEDERA_MESSAGE_PREFIX}${raw.length}`, "utf8"), raw]);
}

/**
 * True when `signature` (raw, or a SignatureMap; hex or base64) signs `message`, plain or with the Hedera wallet prefix, under `key`.
 * Throws UnsupportedAccountKeyError for key types it cannot check.
 */
export function verifyHederaSignature(message: string, signature: string, key: AccountKey): boolean {
  let pub: PublicKey;
  if (key._type === "ECDSA_SECP256K1") pub = PublicKey.fromStringECDSA(key.key);
  else if (key._type === "ED25519") pub = PublicKey.fromStringED25519(key.key);
  else throw new UnsupportedAccountKeyError(key._type);
  const raw = Buffer.from(message, "utf8");
  const prefixed = hederaPrefixedMessage(message);
  for (const sig of signatureCandidates(signature)) {
    for (const msg of [raw, prefixed]) {
      try {
        if (pub.verify(msg, sig)) return true;
      } catch {
        // malformed signature for this key type: try the next candidate
      }
    }
  }
  return false;
}
