// X API v2 client for the bot (PROPOSAL 6.1, pay-per-use). Reads use the app bearer token; posting uses the bot user's OAuth 2.0 token,
// refreshed with the stored refresh token (X rotates it on every refresh, so the new pair is persisted through a TokenStore).
// Rate-limit aware (per-endpoint buckets from the x-rate-limit-* headers) and cost aware (every call reports its USD cost).
import { z } from "zod";
import { fetchWithRetry } from "../lib/http.js";
import { createLogger, registerSecrets, type Logger } from "../lib/log.js";
import { systemClock } from "../lib/clock.js";
import type { Clock } from "../shared/ports.js";

export const X_API_BASE = "https://api.x.com";
export const X_AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";

/** Pay-per-use prices (USD). Owned reads are billed per resource returned; a summoned reply is one write; a post with a URL costs far more. */
export const X_COST_USD = { readResource: 0.001, reply: 0.01, replyWithUrl: 0.2 } as const;

const TweetSchema = z
  .object({
    id: z.string(),
    text: z.string().default(""),
    author_id: z.string().optional(),
    conversation_id: z.string().optional(),
    created_at: z.string().optional(),
    referenced_tweets: z.array(z.object({ type: z.string(), id: z.string() })).optional(),
  })
  .passthrough();
const UserSchema = z.object({ id: z.string(), username: z.string().optional(), name: z.string().optional() }).passthrough();
const IncludesSchema = z.object({ users: z.array(UserSchema).optional(), tweets: z.array(TweetSchema).optional() }).passthrough();
const MentionsResponseSchema = z
  .object({
    data: z.array(TweetSchema).optional(),
    includes: IncludesSchema.optional(),
    meta: z.object({ newest_id: z.string().optional(), oldest_id: z.string().optional(), result_count: z.number().optional(), next_token: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();
const TweetResponseSchema = z.object({ data: TweetSchema.optional(), includes: IncludesSchema.optional() }).passthrough();
const PostResponseSchema = z.object({ data: z.object({ id: z.string(), text: z.string().optional() }).passthrough() }).passthrough();
const TokenResponseSchema = z
  .object({ access_token: z.string().min(1), refresh_token: z.string().optional(), expires_in: z.number().optional(), token_type: z.string().optional(), scope: z.string().optional() })
  .passthrough();
const MeResponseSchema = z.object({ data: z.object({ id: z.string(), username: z.string().optional() }).passthrough() }).passthrough();

export interface XPost {
  id: string;
  text: string;
  authorId?: string;
  conversationId?: string;
  createdAt?: string;
  referenced: { type: string; id: string }[];
}

export interface XUser {
  id: string;
  username?: string;
}

export interface MentionsPage {
  mentions: XPost[];
  /** Posts and users expanded alongside (referenced posts, authors), by id. */
  posts: Map<string, XPost>;
  users: Map<string, XUser>;
  newestId?: string;
  nextToken?: string;
}

export interface UserTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms; unset when unknown (the client then relies on a 401 to refresh). */
  expiresAt?: number;
}

export interface TokenStore {
  load(): Promise<UserTokens | undefined>;
  save(tokens: UserTokens): Promise<void>;
}

export interface CostEvent {
  kind: "read" | "reply";
  endpoint: string;
  /** Billed resources (reads) or 1 (a reply). */
  resources: number;
  usd: number;
  tweetId?: string;
}

export class XApiError extends Error {
  readonly status: number;
  readonly body: string;
  /** Network failures, 5xx and 429 are worth retrying later; 4xx are not. */
  readonly transient: boolean;
  constructor(status: number, endpoint: string, body: string) {
    super(`X API ${status} for ${endpoint}`);
    this.name = "XApiError";
    this.status = status;
    this.body = body.slice(0, 500);
    this.transient = status === 429 || status >= 500 || status === 0;
  }
}

export class XRateLimitError extends XApiError {
  readonly retryAtMs: number;
  constructor(endpoint: string, retryAtMs: number) {
    super(429, endpoint, "rate limited");
    this.name = "XRateLimitError";
    this.retryAtMs = retryAtMs;
  }
}

/** Posting was refused before any request left the process (LIVE_TX / X_POSTING_ENABLED gate or missing user token). */
export class XPostingDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XPostingDisabledError";
  }
}

export interface XClientOptions {
  bearerToken?: string;
  /** OAuth 2.0 app credentials, needed to refresh the bot's user token. */
  clientId?: string;
  clientSecret?: string;
  tokens?: TokenStore;
  /** Gate for every write: false = `reply` throws XPostingDisabledError without a request. Default false. */
  canPost?: () => boolean;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  clock?: Clock;
  logger?: Logger;
  onCost?: (event: CostEvent) => void | Promise<void>;
  timeoutMs?: number;
}

export interface XClient {
  readonly canPost: boolean;
  getMentions(options: { userId: string; sinceId?: string; maxResults?: number; paginationToken?: string }): Promise<MentionsPage>;
  getPost(id: string): Promise<XPost | undefined>;
  reply(options: { text: string; inReplyTo: string }): Promise<{ id: string }>;
}

const TWEET_FIELDS = "id,text,author_id,conversation_id,created_at,referenced_tweets";

function toPost(t: z.infer<typeof TweetSchema>): XPost {
  return {
    id: t.id,
    text: t.text,
    ...(t.author_id ? { authorId: t.author_id } : {}),
    ...(t.conversation_id ? { conversationId: t.conversation_id } : {}),
    ...(t.created_at ? { createdAt: t.created_at } : {}),
    referenced: (t.referenced_tweets ?? []).map((r) => ({ type: r.type, id: r.id })),
  };
}

function expansions(includes: z.infer<typeof IncludesSchema> | undefined): { posts: Map<string, XPost>; users: Map<string, XUser> } {
  const posts = new Map<string, XPost>();
  const users = new Map<string, XUser>();
  for (const t of includes?.tweets ?? []) posts.set(t.id, toPost(t));
  for (const u of includes?.users ?? []) users.set(u.id, { id: u.id, ...(u.username ? { username: u.username } : {}) });
  return { posts, users };
}

/** Numeric compare of snowflake ids (strings). */
export function compareIds(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

async function json<T>(res: Response, endpoint: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T> {
  const text = await res.text();
  if (!res.ok) throw new XApiError(res.status, endpoint, text);
  return schema.parse(text.length === 0 ? {} : JSON.parse(text));
}

export function createXClient(options: XClientOptions): XClient {
  const base = (options.baseUrl ?? X_API_BASE).replace(/\/+$/, "");
  const clock = options.clock ?? systemClock;
  const logger = options.logger ?? createLogger("xbot");
  const buckets = new Map<string, { remaining: number; resetAtMs: number }>();
  let tokens: UserTokens | undefined;
  let tokensLoaded = false;
  let refreshing: Promise<UserTokens> | undefined;
  if (options.bearerToken) registerSecrets([options.bearerToken]);

  const cost = async (event: CostEvent): Promise<void> => {
    logger.info("x api cost", { kind: event.kind, endpoint: event.endpoint, resources: event.resources, usd: event.usd });
    try {
      await options.onCost?.(event);
    } catch (err) {
      logger.warn("x api cost sink failed", { err: String(err) });
    }
  };

  function checkBucket(bucket: string, endpoint: string): void {
    const b = buckets.get(bucket);
    if (b && b.remaining <= 0 && clock.now() < b.resetAtMs) throw new XRateLimitError(endpoint, b.resetAtMs);
  }

  function learn(bucket: string, res: Response): void {
    const remaining = res.headers.get("x-rate-limit-remaining");
    const reset = res.headers.get("x-rate-limit-reset");
    if (remaining === null && reset === null) return;
    const resetSec = reset === null ? NaN : Number(reset);
    buckets.set(bucket, {
      remaining: remaining === null ? 1 : Number(remaining),
      resetAtMs: Number.isFinite(resetSec) ? resetSec * 1000 : clock.now() + 60_000,
    });
  }

  async function send(bucket: string, endpoint: string, url: string, init: Omit<RequestInit, "signal">): Promise<Response> {
    checkBucket(bucket, endpoint);
    let res: Response;
    try {
      res = await fetchWithRetry(url, { ...init, retries: 0, timeoutMs: options.timeoutMs ?? 15_000, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
    } catch (err) {
      throw new XApiError(0, endpoint, err instanceof Error ? err.message : String(err));
    }
    learn(bucket, res);
    if (res.status === 429) {
      const reset = buckets.get(bucket)?.resetAtMs ?? clock.now() + 60_000;
      buckets.set(bucket, { remaining: 0, resetAtMs: Math.max(reset, clock.now() + 1_000) });
      await res.body?.cancel().catch(() => undefined);
      throw new XRateLimitError(endpoint, buckets.get(bucket)!.resetAtMs);
    }
    return res;
  }

  async function currentTokens(): Promise<UserTokens | undefined> {
    if (!tokensLoaded) {
      tokens = await options.tokens?.load();
      tokensLoaded = true;
      if (tokens) registerSecrets([tokens.accessToken, tokens.refreshToken]);
    }
    return tokens;
  }

  function refreshTokens(stale: UserTokens): Promise<UserTokens> {
    refreshing ??= (async () => {
      if (!stale.refreshToken || !options.clientId) throw new XApiError(401, "oauth2/token", "no refresh token or client id configured");
      const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: stale.refreshToken, client_id: options.clientId });
      const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
      if (options.clientSecret) headers.authorization = `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString("base64")}`;
      const res = await send("oauth2/token", "oauth2/token", `${base}/2/oauth2/token`, { method: "POST", headers, body });
      const out = await json(res, "oauth2/token", TokenResponseSchema);
      const next: UserTokens = {
        accessToken: out.access_token,
        // X rotates refresh tokens; keep the old one only when the response omits it.
        refreshToken: out.refresh_token ?? stale.refreshToken,
        ...(out.expires_in ? { expiresAt: clock.now() + out.expires_in * 1000 } : {}),
      };
      registerSecrets([next.accessToken, next.refreshToken]);
      tokens = next;
      await options.tokens?.save(next);
      logger.info("x user token refreshed", { expiresInSec: out.expires_in });
      return next;
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }

  async function userToken(): Promise<UserTokens> {
    let t = await currentTokens();
    if (!t) throw new XPostingDisabledError("no X user token configured (X_USER_ACCESS_TOKEN / X_USER_REFRESH_TOKEN)");
    if (t.expiresAt !== undefined && clock.now() >= t.expiresAt - 60_000 && t.refreshToken) t = await refreshTokens(t);
    return t;
  }

  async function appGet<T>(bucket: string, path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<{ value: T }> {
    if (!options.bearerToken) throw new XApiError(401, path, "X_BEARER_TOKEN is not configured");
    const res = await send(bucket, path, `${base}${path}`, { method: "GET", headers: { authorization: `Bearer ${options.bearerToken}`, accept: "application/json" } });
    return { value: await json(res, path, schema) };
  }

  return {
    get canPost() {
      return options.canPost?.() === true && Boolean(options.tokens);
    },

    async getMentions({ userId, sinceId, maxResults = 100, paginationToken }) {
      const params = new URLSearchParams({
        max_results: String(Math.min(100, Math.max(5, maxResults))),
        "tweet.fields": TWEET_FIELDS,
        expansions: "author_id,referenced_tweets.id,referenced_tweets.id.author_id",
        "user.fields": "id,username",
      });
      if (sinceId) params.set("since_id", sinceId);
      if (paginationToken) params.set("pagination_token", paginationToken);
      const endpoint = `/2/users/${encodeURIComponent(userId)}/mentions`;
      const { value } = await appGet("mentions", `${endpoint}?${params}`, MentionsResponseSchema);
      const { posts, users } = expansions(value.includes);
      const mentions = (value.data ?? []).map(toPost);
      const resources = mentions.length + posts.size + users.size;
      await cost({ kind: "read", endpoint: "GET /2/users/:id/mentions", resources, usd: round(resources * X_COST_USD.readResource) });
      return { mentions, posts, users, ...(value.meta?.newest_id ? { newestId: value.meta.newest_id } : {}), ...(value.meta?.next_token ? { nextToken: value.meta.next_token } : {}) };
    },

    async getPost(id) {
      const params = new URLSearchParams({ "tweet.fields": TWEET_FIELDS, expansions: "author_id", "user.fields": "id,username" });
      const { value } = await appGet("tweets", `/2/tweets/${encodeURIComponent(id)}?${params}`, TweetResponseSchema);
      const resources = (value.data ? 1 : 0) + (value.includes?.users?.length ?? 0) + (value.includes?.tweets?.length ?? 0);
      if (resources > 0) await cost({ kind: "read", endpoint: "GET /2/tweets/:id", resources, usd: round(resources * X_COST_USD.readResource) });
      return value.data ? toPost(value.data) : undefined;
    },

    async reply({ text, inReplyTo }) {
      if (options.canPost?.() !== true) throw new XPostingDisabledError("posting is disabled (needs LIVE_TX=1 and X_POSTING_ENABLED=1)");
      const send401 = async (t: UserTokens): Promise<Response> =>
        send("post-tweets", "POST /2/tweets", `${base}/2/tweets`, {
          method: "POST",
          headers: { authorization: `Bearer ${t.accessToken}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ text, reply: { in_reply_to_tweet_id: inReplyTo } }),
        });
      let res = await send401(await userToken());
      if (res.status === 401) {
        const stale = await currentTokens();
        if (stale?.refreshToken) {
          await res.body?.cancel().catch(() => undefined);
          res = await send401(await refreshTokens(stale));
        }
      }
      const out = await json(res, "POST /2/tweets", PostResponseSchema);
      const hasUrl = /https?:\/\//i.test(text);
      await cost({ kind: "reply", endpoint: "POST /2/tweets", resources: 1, usd: hasUrl ? X_COST_USD.replyWithUrl : X_COST_USD.reply, tweetId: out.data.id });
      return { id: out.data.id };
    },
  };
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6;

// --- OAuth 2.0 (authorization code + PKCE) used by the handle binding (binding.ts) and the bot login (auth.ts) ------------------

export interface OAuthApp {
  clientId: string;
  clientSecret?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface AuthorizationTokens {
  accessToken: string;
  /** Present when the `offline.access` scope was granted. */
  refreshToken?: string;
  /** Seconds until the access token expires. */
  expiresIn?: number;
  /** Space-separated scopes X granted. */
  scope?: string;
}

/** Exchanges an authorization code for a user token (and, with `offline.access`, a refresh token). */
export async function exchangeAuthorizationCode(app: OAuthApp, input: { code: string; codeVerifier: string; redirectUri: string }): Promise<AuthorizationTokens> {
  const base = (app.baseUrl ?? X_API_BASE).replace(/\/+$/, "");
  const body = new URLSearchParams({ grant_type: "authorization_code", code: input.code, redirect_uri: input.redirectUri, code_verifier: input.codeVerifier, client_id: app.clientId });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (app.clientSecret) headers.authorization = `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`;
  let res: Response;
  try {
    res = await fetchWithRetry(`${base}/2/oauth2/token`, { method: "POST", headers, body, retries: 0, ...(app.fetchImpl ? { fetchImpl: app.fetchImpl } : {}) });
  } catch (err) {
    throw new XApiError(0, "oauth2/token", err instanceof Error ? err.message : String(err));
  }
  const out = await json(res, "oauth2/token", TokenResponseSchema);
  return {
    accessToken: out.access_token,
    ...(out.refresh_token ? { refreshToken: out.refresh_token } : {}),
    ...(out.expires_in ? { expiresIn: out.expires_in } : {}),
    ...(out.scope ? { scope: out.scope } : {}),
  };
}

/** The user the access token belongs to (GET /2/users/me). */
export async function fetchAuthenticatedUser(app: Pick<OAuthApp, "baseUrl" | "fetchImpl">, accessToken: string): Promise<XUser> {
  const base = (app.baseUrl ?? X_API_BASE).replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetchWithRetry(`${base}/2/users/me`, { method: "GET", headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" }, retries: 0, ...(app.fetchImpl ? { fetchImpl: app.fetchImpl } : {}) });
  } catch (err) {
    throw new XApiError(0, "users/me", err instanceof Error ? err.message : String(err));
  }
  const out = await json(res, "users/me", MeResponseSchema);
  return { id: out.data.id, ...(out.data.username ? { username: out.data.username } : {}) };
}
