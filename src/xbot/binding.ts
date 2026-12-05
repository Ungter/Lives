// Handle binding (PROPOSAL 6.1, backend only): an X handle can trade only after the app user
//   1. proved they own the X account (OAuth 2.0 authorization code + PKCE -> x_user_id), and
//   2. proved they control a Hedera account (an ECDSA/ED25519 signature of a challenge, verified against the account's public key from the mirror node).
// Both steps write the `users` row (x_user_id, hedera_account). One challenge row (bind_challenges) carries PKCE state and the message to sign.
import { createHash, randomBytes } from "node:crypto";
import { PublicKey } from "@hiero-ledger/sdk";
import { withTransaction, type Db } from "../db/client.js";
import type { Env } from "../config/env.js";
import { ApiError, conflict, invalid, notFound } from "../api/errors.js";
import { systemClock } from "../lib/clock.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { Clock } from "../shared/ports.js";
import { XApiError, X_AUTHORIZE_URL, exchangeAuthorizationCode, fetchAuthenticatedUser, type OAuthApp } from "./client.js";

export const CHALLENGE_TTL_MS = 15 * 60_000;
const HEDERA_PREFIX = "\x19Hedera Signed Message:\n";
const SCOPES = "tweet.read users.read";

export interface BindingDeps {
  db: Db;
  mirror: Pick<MirrorClient, "getAccount">;
  env: Pick<Env, "X_CLIENT_ID" | "X_CLIENT_SECRET" | "X_REDIRECT_URI" | "WEB_ORIGIN">;
  clock?: Clock;
  /** X API base URL and fetch (tests). */
  xBaseUrl?: string;
  fetchImpl?: typeof fetch;
  ttlMs?: number;
}

export interface BindStart {
  state: string;
  /** Where to send the user to sign in with X. */
  authorizeUrl: string;
  /** The text the wallet must sign (HashPack: signMessages). */
  challenge: string;
  expiresAt: string;
}

export interface BindStatus {
  userId: string;
  xUserId?: string;
  hederaAccount?: string;
  /** True when both are set: the X handle can trade. */
  bound: boolean;
}

export interface BindingService {
  start(userId: string, options?: { redirectUri?: string }): Promise<BindStart>;
  completeX(userId: string, input: { state: string; code: string }): Promise<BindStatus & { xUsername?: string }>;
  bindWallet(userId: string, input: { state: string; accountId: string; signature: string }): Promise<BindStatus>;
  status(userId: string): Promise<BindStatus>;
}

// --- crypto helpers --------------------------------------------------------------------------------------------------------------

const b64url = (buf: Buffer): string => buf.toString("base64url");

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

export function challengeMessage(input: { userId: string; nonce: string; expiresAt: string }): string {
  return `Living Takes: bind this Hedera account to my X handle\nuser: ${input.userId}\nnonce: ${input.nonce}\nexpires: ${input.expiresAt}`;
}

/** Reads the protobuf-encoded `SignatureMap` wallets return (sigPair field 1; ed25519 = field 3, ECDSA secp256k1 = field 6). */
function signaturesFromMap(buf: Uint8Array): Uint8Array[] {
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

export interface AccountKey {
  _type: string;
  key: string;
}

/** True when `signature` signs `message` (plain or with Hedera's wallet prefix) under the account key. Throws for key types it cannot check. */
export function verifyWalletSignature(message: string, signature: string, key: AccountKey): boolean {
  let pub: PublicKey;
  if (key._type === "ECDSA_SECP256K1") pub = PublicKey.fromStringECDSA(key.key);
  else if (key._type === "ED25519") pub = PublicKey.fromStringED25519(key.key);
  else throw new ApiError("validation_error", `account key type ${key._type} cannot be verified yet (single ECDSA or ED25519 keys only)`);
  const raw = Buffer.from(message, "utf8");
  const prefixed = Buffer.concat([Buffer.from(`${HEDERA_PREFIX}${raw.length}`, "utf8"), raw]);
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

// --- service -------------------------------------------------------------------------------------------------------------------------

interface ChallengeRow {
  state: string;
  user_id: string;
  message: string;
  code_verifier: string;
  redirect_uri: string;
  expires_at: Date;
  x_bound_at: Date | null;
  wallet_bound_at: Date | null;
}

const ACCOUNT_ID = /^\d+\.\d+\.\d+$/;

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}

export function createBindingService(deps: BindingDeps): BindingService {
  const clock = deps.clock ?? systemClock;
  const ttl = deps.ttlMs ?? CHALLENGE_TTL_MS;
  const { db } = deps;

  const oauthApp = (): OAuthApp => {
    if (!deps.env.X_CLIENT_ID) throw new ApiError("upstream_error", "X sign-in is not configured (X_CLIENT_ID)");
    return {
      clientId: deps.env.X_CLIENT_ID,
      ...(deps.env.X_CLIENT_SECRET ? { clientSecret: deps.env.X_CLIENT_SECRET } : {}),
      ...(deps.xBaseUrl ? { baseUrl: deps.xBaseUrl } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    };
  };

  function redirectFor(requested: string | undefined): string {
    const configured = deps.env.X_REDIRECT_URI;
    if (configured) {
      if (requested !== undefined && requested !== configured) throw invalid("redirectUri does not match X_REDIRECT_URI");
      return configured;
    }
    if (!requested) throw invalid("redirectUri is required (or set X_REDIRECT_URI)");
    let origin: string;
    try {
      origin = new URL(requested).origin;
    } catch {
      throw invalid("redirectUri is not a valid URL");
    }
    const allowed = deps.env.WEB_ORIGIN ? deps.env.WEB_ORIGIN.split(",").map((s) => s.trim()) : ["http://localhost:3000", "http://127.0.0.1:3000"];
    if (!allowed.includes(origin)) throw invalid("redirectUri origin is not an allowed web origin");
    return requested;
  }

  async function load(userId: string, state: string): Promise<ChallengeRow> {
    const { rows } = await db.query<ChallengeRow>(
      "SELECT state, user_id, message, code_verifier, redirect_uri, expires_at, x_bound_at, wallet_bound_at FROM bind_challenges WHERE state = $1 AND user_id = $2",
      [state, userId],
    );
    const row = rows[0];
    if (!row) throw notFound("bind challenge");
    if (row.expires_at.getTime() <= clock.now()) throw conflict("bind challenge expired; start again");
    return row;
  }

  async function status(userId: string): Promise<BindStatus> {
    const { rows } = await db.query<{ x_user_id: string | null; hedera_account: string | null }>("SELECT x_user_id, hedera_account FROM users WHERE id = $1", [userId]);
    const row = rows[0];
    return {
      userId,
      ...(row?.x_user_id ? { xUserId: row.x_user_id } : {}),
      ...(row?.hedera_account ? { hederaAccount: row.hedera_account } : {}),
      bound: Boolean(row?.x_user_id && row?.hedera_account),
    };
  }

  return {
    status,

    async start(userId, options = {}) {
      const app = oauthApp();
      const redirectUri = redirectFor(options.redirectUri);
      const { verifier, challenge: codeChallenge } = pkcePair();
      const state = b64url(randomBytes(24));
      const nonce = randomBytes(16).toString("hex");
      const expiresAt = new Date(clock.now() + ttl).toISOString();
      const message = challengeMessage({ userId, nonce, expiresAt });
      await db.query("INSERT INTO users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [userId]);
      await db.query(
        "INSERT INTO bind_challenges (state, user_id, nonce, message, code_verifier, redirect_uri, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)",
        [state, userId, nonce, message, verifier, redirectUri, expiresAt],
      );
      const params = new URLSearchParams({
        response_type: "code",
        client_id: app.clientId,
        redirect_uri: redirectUri,
        scope: SCOPES,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      });
      return { state, authorizeUrl: `${X_AUTHORIZE_URL}?${params}`, challenge: message, expiresAt };
    },

    async completeX(userId, input) {
      const app = oauthApp();
      const row = await load(userId, input.state);
      if (row.x_bound_at) throw conflict("this challenge already bound an X account");
      let xUser;
      try {
        const { accessToken } = await exchangeAuthorizationCode(app, { code: input.code, codeVerifier: row.code_verifier, redirectUri: row.redirect_uri });
        xUser = await fetchAuthenticatedUser(app, accessToken);
      } catch (err) {
        if (err instanceof XApiError) throw new ApiError("validation_error", `X rejected the sign-in (HTTP ${err.status}); start again`);
        throw err;
      }
      try {
        await withTransaction(db, async (tx) => {
          // Single use: only the first completion of a challenge wins.
          const claimed = await tx.query(
            "UPDATE bind_challenges SET x_user_id = $2, x_bound_at = now() WHERE state = $1 AND x_bound_at IS NULL AND expires_at > $3::timestamptz",
            [row.state, xUser.id, new Date(clock.now()).toISOString()],
          );
          if ((claimed.rowCount ?? 0) === 0) throw conflict("this challenge was already used or has expired");
          await tx.query("UPDATE users SET x_user_id = $2 WHERE id = $1", [userId, xUser.id]);
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict("that X account is already bound to another user");
        throw err;
      }
      return { ...(await status(userId)), ...(xUser.username ? { xUsername: xUser.username } : {}) };
    },

    async bindWallet(userId, input) {
      if (!ACCOUNT_ID.test(input.accountId)) throw invalid("accountId must look like 0.0.1234");
      const row = await load(userId, input.state);
      if (row.wallet_bound_at) throw conflict("this challenge already bound a wallet");
      let account;
      try {
        account = await deps.mirror.getAccount(input.accountId);
      } catch {
        throw new ApiError("upstream_error", `could not read account ${input.accountId} from the mirror node`);
      }
      if (account.deleted) throw invalid(`account ${input.accountId} is deleted`);
      if (!account.key) throw invalid(`account ${input.accountId} has no public key on the mirror node`);
      if (!verifyWalletSignature(row.message, input.signature, account.key)) throw invalid("signature does not match the account's public key");
      try {
        await withTransaction(db, async (tx) => {
          const claimed = await tx.query(
            "UPDATE bind_challenges SET wallet_account = $2, wallet_bound_at = now() WHERE state = $1 AND wallet_bound_at IS NULL AND expires_at > $3::timestamptz",
            [row.state, input.accountId, new Date(clock.now()).toISOString()],
          );
          if ((claimed.rowCount ?? 0) === 0) throw conflict("this challenge was already used or has expired");
          await tx.query("UPDATE users SET hedera_account = $2 WHERE id = $1", [userId, input.accountId]);
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict("that Hedera account is already bound to another user");
        throw err;
      }
      return status(userId);
    },
  };
}
