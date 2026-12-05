// Stock eligibility (N2): tokenized equities are offered only when STOCKS_ENABLED=1 AND the user's `stocksEligible` flag is set. The flag is
// written solely by an owner-signed jurisdiction attestation (like a hard-rule change it needs `ownerSig`; when the owner's EVM address is
// known the signature is verified over the attestation text, else presence is enough, as for profile hard rules). Fails closed everywhere:
// no record, a revoked record, a blocked jurisdiction or STOCKS_ENABLED=0 all mean "not eligible".
import { recoverMessageAddress, getAddress, type Hex } from "viem";
import type { Queryable } from "../db/client.js";
import { hashJson } from "../lib/hash.js";
import { systemClock } from "../lib/clock.js";
import type { Clock } from "../shared/ports.js";
import { BLOCKED_STOCK_JURISDICTIONS } from "./constants.js";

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

export type EligibilityErrorCode = "owner_signature_required" | "owner_signature_invalid" | "invalid_jurisdiction" | "stocks_disabled";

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

export interface AttestationDeps {
  store: EligibilityStore;
  /** STOCKS_ENABLED. Attesting while the feature is off is refused: the flag would have no effect and would mislead. */
  enabled: boolean;
  clock?: Clock;
  /** The owner's EVM address; when set the signature must be an EIP-191 signature by it over `attestationText`. */
  ownerAddress?: string;
  blockedJurisdictions?: readonly string[];
}

export interface AttestationInput {
  userId: string;
  /** ISO 3166-1 alpha-2 country code of residence. */
  jurisdiction: string;
  ownerSig: string | undefined;
}

/** Records an attestation. A blocked jurisdiction stores `eligible: false` (and so revokes an earlier eligibility). */
export async function attestStocksEligibility(deps: AttestationDeps, input: AttestationInput): Promise<StockEligibilityRecord> {
  if (!deps.enabled) throw new StockEligibilityError("stocks_disabled", "tokenized stocks are disabled (STOCKS_ENABLED=0)");
  const jurisdiction = input.jurisdiction.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(jurisdiction)) throw new StockEligibilityError("invalid_jurisdiction", "jurisdiction must be an ISO 3166-1 alpha-2 country code");
  const sig = input.ownerSig?.trim();
  if (!sig) throw new StockEligibilityError("owner_signature_required", "the jurisdiction attestation needs the owner's signature (ownerSig)");
  const attestation = attestationText(input.userId, jurisdiction);
  if (deps.ownerAddress) {
    let recovered: string | undefined;
    try {
      recovered = getAddress(await recoverMessageAddress({ message: attestation, signature: sig as Hex }));
    } catch {
      recovered = undefined;
    }
    if (!recovered || recovered !== getAddress(deps.ownerAddress)) throw new StockEligibilityError("owner_signature_invalid", "ownerSig is not the owner's signature over the attestation text");
  }
  const blocked = (deps.blockedJurisdictions ?? BLOCKED_STOCK_JURISDICTIONS).map((j) => j.toUpperCase());
  const record: StockEligibilityRecord = {
    userId: input.userId,
    eligible: !blocked.includes(jurisdiction),
    jurisdiction,
    attestation,
    attestationHash: hashJson({ userId: input.userId, jurisdiction, attestation }),
    ownerSig: sig,
    attestedAt: new Date((deps.clock ?? systemClock).now()).toISOString(),
  };
  await deps.store.put(record);
  return record;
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
