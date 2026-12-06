// Tokenized-stock eligibility endpoints (N2):
//   GET    /profile/stocks-eligibility                         { enabled, stocksEligible, record?, linkedAccount?, ownerKey, blocked[] }
//   GET    /profile/stocks-eligibility/attestation?jurisdiction=DE  { jurisdiction, text, blocked, reason? } the exact text to sign
//   POST   /profile/stocks-eligibility                         { jurisdiction, ownerSig } signed jurisdiction attestation
//   DELETE /profile/stocks-eligibility                         withdraws eligibility (risk-reducing: no signature)
// ownerSig is a `hedera_signMessage` SignatureMap (base64 or hex) by the user's linked wallet (users.hedera_account, key from the mirror
// node), or an EIP-191 signature by STOCKS_OWNER_ADDRESS. 403 owner_signature_required when it is missing, wrong, or there is nothing to
// verify it against (details.reason = "wallet_not_linked"). The flag only has an effect when STOCKS_ENABLED=1 (src/stocks).
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { Clock } from "../shared/ports.js";
import {
  BLOCKED_STOCK_JURISDICTIONS,
  STOCK_JURISDICTION_BLOCK_REASONS,
  StockEligibilityError,
  attestStocksEligibility,
  attestationText,
  createPgEligibilityStore,
  revokeStocksEligibility,
  type AttestationSigner,
  type EligibilityStore,
  type LinkedWallet,
  type StockEligibilityRecord,
} from "../stocks/index.js";
import { ApiError, invalid, zodDetails } from "./errors.js";

export interface BlockedJurisdiction {
  code: string;
  reason: string;
}

export interface StocksStatus {
  enabled: boolean;
  stocksEligible: boolean;
  record?: StockEligibilityRecord;
  /** The Hedera account the attestation must be signed with (users.hedera_account). */
  linkedAccount?: string;
  /** STOCKS_OWNER_ADDRESS is set: an EIP-191 signature by it is accepted too (scripts, the operator). */
  ownerKey: boolean;
  blocked: BlockedJurisdiction[];
}

export interface AttestationPreview {
  jurisdiction: string;
  text: string;
  blocked: boolean;
  reason?: string;
}

export interface StocksApi {
  status(userId: string): Promise<StocksStatus>;
  attestation(userId: string, jurisdiction: string): AttestationPreview;
  attest(userId: string, input: { jurisdiction: string; ownerSig?: string }): Promise<StockEligibilityRecord & { signer?: AttestationSigner }>;
  revoke(userId: string): Promise<StockEligibilityRecord | undefined>;
}

const blockReason = (code: string): string => STOCK_JURISDICTION_BLOCK_REASONS[code] ?? "Not eligible for tokenized stocks";

export interface StocksApiDeps {
  env: Pick<Env, "STOCKS_ENABLED" | "STOCKS_OWNER_ADDRESS">;
  db?: Db;
  store?: EligibilityStore;
  clock?: Clock;
  /** Reads the account key of the linked wallet. Without it a linked wallet cannot be verified (attestations need STOCKS_OWNER_ADDRESS). */
  mirror?: Pick<MirrorClient, "getAccount">;
  /** The user's linked Hedera account. Default: users.hedera_account over db. */
  linkedAccount?: (userId: string) => Promise<string | undefined>;
}

export function createStocksApi(deps: StocksApiDeps): StocksApi {
  const store = deps.store ?? createPgEligibilityStore(deps.db!);
  const enabled = deps.env.STOCKS_ENABLED;
  const linkedAccount =
    deps.linkedAccount ??
    (async (userId: string): Promise<string | undefined> => {
      if (!deps.db) return undefined;
      const { rows } = await deps.db.query<{ hedera_account: string | null }>("SELECT hedera_account FROM users WHERE id = $1", [userId]);
      return rows[0]?.hedera_account ?? undefined;
    });
  const linkedWallet = async (userId: string): Promise<LinkedWallet | undefined> => {
    const accountId = await linkedAccount(userId);
    if (!accountId) return undefined;
    if (!deps.mirror) throw new StockEligibilityError("wallet_unavailable", "the mirror node is not configured: the linked wallet's key cannot be read");
    let account;
    try {
      account = await deps.mirror.getAccount(accountId);
    } catch {
      throw new StockEligibilityError("wallet_unavailable", `could not read account ${accountId} from the mirror node`);
    }
    return { accountId, key: account.deleted ? undefined : (account.key ?? undefined) };
  };
  const blocked = BLOCKED_STOCK_JURISDICTIONS.map((code) => ({ code, reason: blockReason(code) }));
  return {
    async status(userId) {
      const [record, account] = await Promise.all([store.get(userId), linkedAccount(userId)]);
      return {
        enabled,
        stocksEligible: enabled && record?.eligible === true,
        ...(record ? { record } : {}),
        ...(account ? { linkedAccount: account } : {}),
        ownerKey: Boolean(deps.env.STOCKS_OWNER_ADDRESS),
        blocked,
      };
    },
    attestation(userId, jurisdiction) {
      const code = jurisdiction.trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(code)) throw new StockEligibilityError("invalid_jurisdiction", "jurisdiction must be an ISO 3166-1 alpha-2 country code");
      const isBlocked = BLOCKED_STOCK_JURISDICTIONS.includes(code);
      return { jurisdiction: code, text: attestationText(userId, code), blocked: isBlocked, ...(isBlocked ? { reason: blockReason(code) } : {}) };
    },
    attest: (userId, input) =>
      attestStocksEligibility(
        {
          store,
          enabled,
          linkedWallet,
          ...(deps.clock ? { clock: deps.clock } : {}),
          ...(deps.env.STOCKS_OWNER_ADDRESS ? { ownerAddress: deps.env.STOCKS_OWNER_ADDRESS } : {}),
        },
        { userId, jurisdiction: input.jurisdiction, ownerSig: input.ownerSig },
      ),
    revoke: (userId) => revokeStocksEligibility({ store, ...(deps.clock ? { clock: deps.clock } : {}) }, userId),
  };
}

const AttestBodySchema = z.object({ jurisdiction: z.string().length(2), ownerSig: z.string().max(4_096).optional() }).strict();

function toApiError(err: unknown): unknown {
  if (!(err instanceof StockEligibilityError)) return err;
  switch (err.code) {
    case "owner_signature_required":
    case "owner_signature_invalid":
    case "wallet_not_linked":
      return new ApiError("owner_signature_required", err.message, { reason: err.code });
    case "wallet_unavailable":
      return new ApiError("upstream_error", err.message);
    case "stocks_disabled":
      return new ApiError("conflict", err.message);
    default:
      return invalid(err.message);
  }
}

export function registerStocksRoutes(app: Hono, deps: { stocks: StocksApi; userOf: (c: Context) => Promise<string> }): void {
  app.get("/profile/stocks-eligibility", async (c) => c.json(await deps.stocks.status(await deps.userOf(c))));

  app.get("/profile/stocks-eligibility/attestation", async (c) => {
    const userId = await deps.userOf(c);
    try {
      return c.json(deps.stocks.attestation(userId, c.req.query("jurisdiction") ?? ""));
    } catch (err) {
      throw toApiError(err);
    }
  });

  app.post("/profile/stocks-eligibility", async (c) => {
    const text = await c.req.text();
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw invalid("request body must be valid JSON");
    }
    const parsed = AttestBodySchema.safeParse(raw);
    if (!parsed.success) throw new ApiError("validation_error", "request validation failed", zodDetails(parsed.error));
    const userId = await deps.userOf(c);
    try {
      const { signer, ...record } = await deps.stocks.attest(userId, parsed.data);
      return c.json(
        {
          ...(await deps.stocks.status(userId)),
          record,
          ...(signer ? { signer } : {}),
          ...(record.eligible ? {} : { reason: `jurisdiction ${record.jurisdiction} is not eligible for tokenized stocks: ${blockReason(record.jurisdiction)}` }),
        },
        201,
      );
    } catch (err) {
      throw toApiError(err);
    }
  });

  app.delete("/profile/stocks-eligibility", async (c) => {
    const userId = await deps.userOf(c);
    await deps.stocks.revoke(userId);
    return c.json(await deps.stocks.status(userId));
  });
}
