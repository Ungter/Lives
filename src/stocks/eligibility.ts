// Stock eligibility (N2): tokenized equities are offered only when STOCKS_ENABLED=1 AND the user's `stocksEligible` flag is set. The flag is
// written solely by a signed jurisdiction attestation over `attestationText`: signed by the user's linked Hedera wallet (`hedera_signMessage`,
// checked against the account key on the mirror node) or, for scripts and the operator, EIP-191 by STOCKS_OWNER_ADDRESS. Without either
// there is nothing to verify against and the attestation is refused. Hunch checks no identity: this attestation is the only gate.
// Fails closed everywhere: no record, a revoked record, a blocked jurisdiction or STOCKS_ENABLED=0 all mean "not eligible".
import { recoverMessageAddress, getAddress, type Hex } from "viem";
import type { Queryable } from "../db/client.js";
import { hashJson } from "../lib/hash.js";
import { systemClock } from "../lib/clock.js";
import type { Clock } from "../shared/ports.js";
import { BLOCKED_STOCK_JURISDICTIONS } from "./constants.js";
import { UnsupportedAccountKeyError, verifyHederaSignature, type AccountKey } from "../lib/hedera-signature.js";

export interface StockEligibilityRecord {
  userId: string;
  eligible: boolean;
  jurisdiction: string;
  attestation: string;
  attestationHash: string;
  ownerSig?: string;
  attestedAt: string;
}

export interface EligibilityStore {
  get(userId: string): Promise<StockEligibilityRecord | undefined>;
  put(record: StockEligibilityRecord): Promise<void>;
}

export type EligibilityErrorCode =
  | "owner_signature_required"
  | "owner_signature_invalid"
  | "wallet_not_linked"
  | "wallet_unavailable"
  | "invalid_jurisdiction"
  | "stocks_disabled";

export class StockEligibilityError extends Error {
  readonly code: EligibilityErrorCode;
  constructor(code: EligibilityErrorCode, message: string) {
    super(message);
    this.name = "StockEligibilityError";
    this.code = code;
  }
}

export function createMemoryEligibilityStore(): EligibilityStore {
  const rows = new Map<string, StockEligibilityRecord>();
  return {
    get: async (userId) => rows.get(userId),
    put: async (record) => void rows.set(record.userId, { ...record }),
  };
}

interface Row {
  user_id: string;
  eligible: boolean;
  jurisdiction: string;
  attestation: string;
  attestation_hash: string;
  owner_sig: string | null;
  attested_at: Date | string;
}

export function createPgEligibilityStore(db: Queryable): EligibilityStore {
  return {
    async get(userId) {
      const res = await db.query<Row>("SELECT user_id, eligible, jurisdiction, attestation, attestation_hash, owner_sig, attested_at FROM stock_eligibility WHERE user_id = $1", [userId]);
      const r = res.rows[0];
      if (!r) return undefined;
      return {
        userId: r.user_id,
        eligible: r.eligible,
        jurisdiction: r.jurisdiction,
        attestation: r.attestation,
        attestationHash: r.attestation_hash,
        ...(r.owner_sig ? { ownerSig: r.owner_sig } : {}),
        attestedAt: new Date(r.attested_at).toISOString(),
      };
    },
    async put(record) {
      await db.query("INSERT INTO users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [record.userId]);
      await db.query(
        `INSERT INTO stock_eligibility (user_id, eligible, jurisdiction, attestation, attestation_hash, owner_sig, attested_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (user_id) DO UPDATE SET eligible = EXCLUDED.eligible, jurisdiction = EXCLUDED.jurisdiction, attestation = EXCLUDED.attestation,
           attestation_hash = EXCLUDED.attestation_hash, owner_sig = EXCLUDED.owner_sig, attested_at = EXCLUDED.attested_at`,
        [record.userId, record.eligible, record.jurisdiction, record.attestation, record.attestationHash, record.ownerSig ?? null, record.attestedAt],
      );
    },
  };
}

/** The statement the owner signs. Deterministic so the signature can be re-verified later from the stored text. */
export function attestationText(userId: string, jurisdiction: string): string {
  return `I attest that I am not resident in or subject to the laws of a restricted jurisdiction, that my jurisdiction of residence is ${jurisdiction.toUpperCase()}, and that I may lawfully trade tokenized stocks and ETFs through Living Takes. Account: ${userId}.`;
}

/** The Hedera account linked to a user (users.hedera_account, set by the "Trade from X" wallet step) and its key from the mirror node. */
export interface LinkedWallet {
  accountId: string;
  /** Undefined when the mirror node reports no key (or the account is deleted): nothing can then verify a signature. */
  key: AccountKey | undefined;
}

export interface AttestationDeps {
  store: EligibilityStore;
  /** STOCKS_ENABLED. Attesting while the feature is off is refused: the flag would have no effect and would mislead. */
  enabled: boolean;
  clock?: Clock;
  /** STOCKS_OWNER_ADDRESS (scripts, the operator): an EIP-191 signature by it over `attestationText` is accepted. */
  ownerAddress?: string;
  /**
   * The user's linked wallet. A `hedera_signMessage` signature (SignatureMap or raw, hex or base64) over `attestationText` by its key is
   * accepted. Throw StockEligibilityError("wallet_unavailable") when the key cannot be read.
   */
  linkedWallet?: (userId: string) => Promise<LinkedWallet | undefined>;
  blockedJurisdictions?: readonly string[];
}

export interface AttestationInput {
  userId: string;
  /** ISO 3166-1 alpha-2 country code of residence. */
  jurisdiction: string;
  ownerSig: string | undefined;
}

/** How the attestation signature was verified. */
export type AttestationSigner = { kind: "wallet"; accountId: string } | { kind: "owner"; address: string };

async function eip191Signer(message: string, sig: string): Promise<string | undefined> {
  if (!/^0x[0-9a-f]{130}$/i.test(sig)) return undefined;
  try {
    return getAddress(await recoverMessageAddress({ message, signature: sig as Hex }));
  } catch {
    return undefined;
  }
}

/**
 * Checks the attestation signature: an EIP-191 signature by STOCKS_OWNER_ADDRESS, or a Hedera wallet signature by the user's linked
 * account key. With neither an owner address nor a linked wallet there is nothing to verify against, so the attestation is refused.
 */
async function verifyAttestationSignature(deps: AttestationDeps, userId: string, attestation: string, sig: string | undefined): Promise<AttestationSigner> {
  if (sig && deps.ownerAddress) {
    const recovered = await eip191Signer(attestation, sig);
    if (recovered && recovered === getAddress(deps.ownerAddress)) return { kind: "owner", address: recovered };
  }
  const wallet = deps.linkedWallet ? await deps.linkedWallet(userId) : undefined;
  if (!wallet) {
    if (!deps.ownerAddress)
      throw new StockEligibilityError("wallet_not_linked", "link a Hedera wallet first (Profile > Trade from X > Hedera wallet): the attestation must be signed by it");
    if (!sig) throw new StockEligibilityError("owner_signature_required", "the jurisdiction attestation needs a signature (ownerSig)");
    throw new StockEligibilityError("owner_signature_invalid", "ownerSig is not the owner's signature over the attestation text, and no wallet is linked");
  }
  if (!sig) throw new StockEligibilityError("owner_signature_required", `the jurisdiction attestation needs a signature by the linked wallet ${wallet.accountId} (ownerSig)`);
  if (!wallet.key) throw new StockEligibilityError("owner_signature_invalid", `the linked account ${wallet.accountId} has no public key on the mirror node`);
  let ok: boolean;
  try {
    ok = verifyHederaSignature(attestation, sig, wallet.key);
  } catch (err) {
    if (err instanceof UnsupportedAccountKeyError) throw new StockEligibilityError("owner_signature_invalid", err.message);
    throw err;
  }
  if (!ok) throw new StockEligibilityError("owner_signature_invalid", `the signature is not by the linked account ${wallet.accountId} over the attestation text`);
  return { kind: "wallet", accountId: wallet.accountId };
}

/** Records an attestation. A blocked jurisdiction stores `eligible: false` (and so revokes an earlier eligibility). */
export async function attestStocksEligibility(deps: AttestationDeps, input: AttestationInput): Promise<StockEligibilityRecord & { signer: AttestationSigner }> {
  if (!deps.enabled) throw new StockEligibilityError("stocks_disabled", "tokenized stocks are disabled (STOCKS_ENABLED=0)");
  const jurisdiction = input.jurisdiction.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(jurisdiction)) throw new StockEligibilityError("invalid_jurisdiction", "jurisdiction must be an ISO 3166-1 alpha-2 country code");
  const sig = input.ownerSig?.trim() || undefined;
  const attestation = attestationText(input.userId, jurisdiction);
  const signer = await verifyAttestationSignature(deps, input.userId, attestation, sig);
  const blocked = (deps.blockedJurisdictions ?? BLOCKED_STOCK_JURISDICTIONS).map((j) => j.toUpperCase());
  const record: StockEligibilityRecord = {
    userId: input.userId,
    eligible: !blocked.includes(jurisdiction),
    jurisdiction,
    attestation,
    attestationHash: hashJson({ userId: input.userId, jurisdiction, attestation }),
    ...(sig ? { ownerSig: sig } : {}),
    attestedAt: new Date((deps.clock ?? systemClock).now()).toISOString(),
  };
  await deps.store.put(record);
  return { ...record, signer };
}

/** Withdraws eligibility (risk-reducing, so no signature is needed). */
export async function revokeStocksEligibility(deps: Pick<AttestationDeps, "store" | "clock">, userId: string): Promise<StockEligibilityRecord | undefined> {
  const current = await deps.store.get(userId);
  if (!current) return undefined;
  const next = { ...current, eligible: false, attestedAt: new Date((deps.clock ?? systemClock).now()).toISOString() };
  await deps.store.put(next);
  return next;
}

/** True only when the feature is on and the user holds a current, eligible attestation. Never throws: a store error means not eligible. */
export async function isStocksEligible(deps: { store: EligibilityStore; enabled: boolean }, userId: string): Promise<boolean> {
  if (!deps.enabled) return false;
  try {
    return (await deps.store.get(userId))?.eligible === true;
  } catch {
    return false;
  }
}
