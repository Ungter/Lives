// Tokenized-stock eligibility (src/api/stocks-routes.ts): the jurisdiction attestation, signed with the wallet linked under "Trade from X".
// Plain fetch like bind.ts; without the API, demo data answers GET with a disabled status (src/lib/demo.ts).
import { API_URL, ApiClientError } from "./api";
import { authHeaders } from "./owner-key";

export interface StockEligibilityRecord {
  userId: string;
  eligible: boolean;
  jurisdiction: string;
  attestation: string;
  attestationHash: string;
  ownerSig?: string;
  attestedAt: string;
}

export interface BlockedJurisdiction {
  code: string;
  reason: string;
}

export interface StocksStatus {
  /** STOCKS_ENABLED on the API. Off: no stock legs for anyone. */
  enabled: boolean;
  stocksEligible: boolean;
  record?: StockEligibilityRecord;
  /** The Hedera account the attestation must be signed with. */
  linkedAccount?: string;
  /** The operator's EIP-191 key (STOCKS_OWNER_ADDRESS) can attest too. */
  ownerKey: boolean;
  blocked: BlockedJurisdiction[];
  /** Answered by demo data, not the API. */
  demo?: boolean;
}

export type AttestationSigner = { kind: "wallet"; accountId: string } | { kind: "owner"; address: string };

export interface AttestationPreview {
  jurisdiction: string;
  /** The exact text to sign. */
  text: string;
  blocked: boolean;
  reason?: string;
}

const DEMO_ALLOWED = process.env.NEXT_PUBLIC_DEMO !== "0";
const PATH = "/profile/stocks-eligibility";

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { ...init, headers: init.body ? { "content-type": "application/json", ...authHeaders() } : authHeaders(), cache: "no-store" });
  } catch {
    if (DEMO_ALLOWED) {
      const { demoRequest } = await import("./demo");
      try {
        return await demoRequest<T>(path, init);
      } catch (err) {
        const e = err as { status?: number; code?: string; message?: string };
        throw new ApiClientError(e.status ?? 500, e.code ?? "demo_error", e.message ?? "Demo data error.");
      }
    }
    throw new ApiClientError(0, "network_error", `Cannot reach the API at ${API_URL}. Is it running?`);
  }
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    throw new ApiClientError(res.status, "bad_response", `Unexpected response from the API (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    const err = (parsed as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
    throw new ApiClientError(res.status, err?.code ?? "http_error", err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  return parsed as T;
}

export const stocksApi = {
  status: () => call<StocksStatus>(PATH),
  /** The exact attestation text for a jurisdiction (ISO 3166-1 alpha-2). */
  attestation: (jurisdiction: string) => call<AttestationPreview>(`${PATH}/attestation?jurisdiction=${encodeURIComponent(jurisdiction)}`),
  /** ownerSig: the wallet's hedera_signMessage SignatureMap over `attestation(jurisdiction).text`. */
  attest: (jurisdiction: string, ownerSig: string) =>
    call<StocksStatus & { record: StockEligibilityRecord; signer?: AttestationSigner; reason?: string }>(PATH, { method: "POST", body: JSON.stringify({ jurisdiction, ownerSig }) }),
  withdraw: () => call<StocksStatus>(PATH, { method: "DELETE" }),
};

/** The API refused because no wallet is linked (and no operator key is configured). */
export function isWalletNotLinked(err: unknown): boolean {
  return err instanceof ApiClientError && (err.details as { reason?: string } | undefined)?.reason === "wallet_not_linked";
}

/** ISO 3166-1 alpha-2 codes (officially assigned). */
export const ISO_COUNTRIES: readonly string[] = (
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO " +
  "CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR " +
  "HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN " +
  "MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD " +
  "SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE " +
  "YT ZA ZM ZW"
).split(" ");

/** English country names, sorted by name. */
export function countryOptions(): { code: string; name: string }[] {
  let names: Intl.DisplayNames | undefined;
  try {
    names = new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    names = undefined;
  }
  return ISO_COUNTRIES.map((code) => ({ code, name: names?.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name, "en"));
}
