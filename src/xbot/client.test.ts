import { describe, expect, it } from "vitest";
import { createManualClock } from "../lib/clock.js";
import { X_COST_USD, XApiError, XPostingDisabledError, XRateLimitError, createXClient, exchangeAuthorizationCode, fetchAuthenticatedUser, type CostEvent } from "./client.js";
import { createMemoryTokenStore } from "./tokens.js";

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body?: string;
}

function fakeFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = { url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers), ...(init?.body ? { body: String(init.body) } : {}) };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, init: ResponseInit = {}): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });

describe("X client: reads", () => {
  const page = {
    data: [
      { id: "20", text: "@bot in 50", author_id: "u1", conversation_id: "10", created_at: "2026-01-01T00:00:00.000Z", referenced_tweets: [{ type: "replied_to", id: "10" }] },
      { id: "21", text: "@bot status", author_id: "u1" },
    ],
    includes: { tweets: [{ id: "10", text: "HBAR to the moon", author_id: "u2" }], users: [{ id: "u1", username: "alice" }, { id: "u2", username: "bob" }] },
    meta: { newest_id: "21", oldest_id: "20", result_count: 2 },
  };

  it("polls mentions with the since_id cursor and expansions, using the app bearer token, and reports the cost", async () => {
    const f = fakeFetch(() => json(page));
    const costs: CostEvent[] = [];
    const x = createXClient({ bearerToken: "app-token", fetchImpl: f.impl, onCost: (c) => void costs.push(c) });
    const res = await x.getMentions({ userId: "999", sinceId: "15" });
    const url = new URL(f.calls[0]!.url);
    expect(url.pathname).toBe("/2/users/999/mentions");
    expect(url.searchParams.get("since_id")).toBe("15");
    expect(url.searchParams.get("expansions")).toContain("referenced_tweets.id");
    expect(url.searchParams.get("tweet.fields")).toContain("conversation_id");
    expect(f.calls[0]!.headers.get("authorization")).toBe("Bearer app-token");
    expect(res.mentions.map((m) => m.id)).toEqual(["20", "21"]);
    expect(res.mentions[0]).toMatchObject({ authorId: "u1", conversationId: "10", referenced: [{ type: "replied_to", id: "10" }] });
    expect(res.posts.get("10")?.text).toBe("HBAR to the moon");
    expect(res.users.get("u1")?.username).toBe("alice");
    expect(res.newestId).toBe("21");
    // 2 mentions + 1 expanded post + 2 users = 5 resources at $0.001
    expect(costs).toEqual([{ kind: "read", endpoint: "GET /2/users/:id/mentions", resources: 5, usd: 5 * X_COST_USD.readResource }]);
  });

  it("an empty page is free of data and cost", async () => {
    const f = fakeFetch(() => json({ meta: { result_count: 0 } }));
    const costs: CostEvent[] = [];
    const x = createXClient({ bearerToken: "t", fetchImpl: f.impl, onCost: (c) => void costs.push(c) });
    expect((await x.getMentions({ userId: "1" })).mentions).toEqual([]);
    expect(costs[0]?.usd).toBe(0);
  });

  it("fetches a post by id", async () => {
    const f = fakeFetch(() => json({ data: { id: "10", text: "hello", author_id: "u2" } }));
    const x = createXClient({ bearerToken: "t", fetchImpl: f.impl });
    expect(await x.getPost("10")).toMatchObject({ id: "10", text: "hello", authorId: "u2" });
    expect(new URL(f.calls[0]!.url).pathname).toBe("/2/tweets/10");
  });

  it("without an app bearer token reads fail before any request", async () => {
    const f = fakeFetch(() => json({}));
    const x = createXClient({ fetchImpl: f.impl });
    await expect(x.getMentions({ userId: "1" })).rejects.toBeInstanceOf(XApiError);
    expect(f.calls).toHaveLength(0);
  });

  it("is rate-limit aware: remaining 0 blocks further calls on that endpoint until the reset time, without a request", async () => {
    const clock = createManualClock(1_000_000);
    const resetSec = 1_000 + 900; // clock is 1_000 s
    const f = fakeFetch(() => json({ meta: {} }, { headers: { "x-rate-limit-remaining": "0", "x-rate-limit-reset": String(resetSec) } }));
    const x = createXClient({ bearerToken: "t", fetchImpl: f.impl, clock });
    await x.getMentions({ userId: "1" });
    const err = await x.getMentions({ userId: "1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(XRateLimitError);
    expect((err as XRateLimitError).retryAtMs).toBe(resetSec * 1000);
    expect(f.calls).toHaveLength(1);
    // other endpoints are not blocked, and after the reset the endpoint works again
    await x.getPost("10");
    expect(f.calls).toHaveLength(2);
    clock.set(resetSec * 1000 + 1);
    await x.getMentions({ userId: "1" });
    expect(f.calls).toHaveLength(3);
  });

  it("maps 429 to XRateLimitError and 5xx to a transient XApiError", async () => {
    const clock = createManualClock(0);
    const limited = createXClient({ bearerToken: "t", clock, fetchImpl: fakeFetch(() => new Response("{}", { status: 429, headers: { "x-rate-limit-reset": "120" } })).impl });
    const err = await limited.getMentions({ userId: "1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(XRateLimitError);
    expect((err as XRateLimitError).retryAtMs).toBe(120_000);
    const broken = createXClient({ bearerToken: "t", fetchImpl: fakeFetch(() => new Response("boom", { status: 503 })).impl });
    const e2 = (await broken.getPost("1").catch((e: unknown) => e)) as XApiError;
    expect(e2).toBeInstanceOf(XApiError);
    expect(e2.transient).toBe(true);
    const denied = createXClient({ bearerToken: "t", fetchImpl: fakeFetch(() => new Response("nope", { status: 403 })).impl });
    expect(((await denied.getPost("1").catch((e: unknown) => e)) as XApiError).transient).toBe(false);
  });
});

describe("X client: replies", () => {
  const posted = () => json({ data: { id: "900", text: "ok" } }, { status: 201 });

  it("refuses to post unless the gate is open, without sending anything", async () => {
    const f = fakeFetch(posted);
    const tokens = createMemoryTokenStore({ accessToken: "user-token" });
    const closed = createXClient({ bearerToken: "t", tokens, fetchImpl: f.impl, canPost: () => false });
    expect(closed.canPost).toBe(false);
    await expect(closed.reply({ text: "hi", inReplyTo: "20" })).rejects.toBeInstanceOf(XPostingDisabledError);
    const noGate = createXClient({ bearerToken: "t", tokens, fetchImpl: f.impl });
    await expect(noGate.reply({ text: "hi", inReplyTo: "20" })).rejects.toBeInstanceOf(XPostingDisabledError);
    expect(f.calls).toHaveLength(0);
  });

  it("posts a reply with the user token as a summoned reply ($0.010)", async () => {
    const f = fakeFetch(posted);
    const costs: CostEvent[] = [];
    const x = createXClient({ bearerToken: "app", tokens: createMemoryTokenStore({ accessToken: "user-token" }), fetchImpl: f.impl, canPost: () => true, onCost: (c) => void costs.push(c) });
    expect(x.canPost).toBe(true);
    expect(await x.reply({ text: "Opened 0xabc", inReplyTo: "20" })).toEqual({ id: "900" });
    expect(f.calls[0]).toMatchObject({ url: "https://api.x.com/2/tweets", method: "POST" });
    expect(f.calls[0]!.headers.get("authorization")).toBe("Bearer user-token");
    expect(JSON.parse(f.calls[0]!.body!)).toEqual({ text: "Opened 0xabc", reply: { in_reply_to_tweet_id: "20" } });
    expect(costs).toEqual([{ kind: "reply", endpoint: "POST /2/tweets", resources: 1, usd: 0.01, tweetId: "900" }]);
  });

  it("a reply that contains a URL is billed at the URL rate", async () => {
    const costs: CostEvent[] = [];
    const x = createXClient({ tokens: createMemoryTokenStore({ accessToken: "u" }), fetchImpl: fakeFetch(posted).impl, canPost: () => true, onCost: (c) => void costs.push(c) });
    await x.reply({ text: "see https://hashscan.io/x", inReplyTo: "20" });
    expect(costs[0]?.usd).toBe(X_COST_USD.replyWithUrl);
  });
});

describe("X client: user token refresh", () => {
  const refreshBody = { access_token: "new-access", refresh_token: "new-refresh", expires_in: 7200, token_type: "bearer" };

  it("refreshes on a 401, retries once, and persists the rotated pair", async () => {
    const tokens = createMemoryTokenStore({ accessToken: "old-access", refreshToken: "old-refresh" });
    const f = fakeFetch((call) => {
      if (call.url.endsWith("/2/oauth2/token")) return json(refreshBody);
      return call.headers.get("authorization") === "Bearer new-access" ? json({ data: { id: "901" } }, { status: 201 }) : new Response("unauthorized", { status: 401 });
    });
    const clock = createManualClock(5_000_000);
    const x = createXClient({ tokens, clientId: "cid", clientSecret: "csecret", fetchImpl: f.impl, canPost: () => true, clock });
    expect(await x.reply({ text: "hello", inReplyTo: "20" })).toEqual({ id: "901" });
    expect(f.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(["POST /2/tweets", "POST /2/oauth2/token", "POST /2/tweets"]);
    const refresh = f.calls[1]!;
    expect(new URLSearchParams(refresh.body).get("grant_type")).toBe("refresh_token");
    expect(new URLSearchParams(refresh.body).get("refresh_token")).toBe("old-refresh");
    expect(refresh.headers.get("authorization")).toBe(`Basic ${Buffer.from("cid:csecret").toString("base64")}`);
    expect(tokens.current()).toEqual({ accessToken: "new-access", refreshToken: "new-refresh", expiresAt: 5_000_000 + 7_200_000 });
  });

  it("refreshes before sending when the stored access token is about to expire, and shares one refresh between concurrent posts", async () => {
    const clock = createManualClock(1_000);
    const tokens = createMemoryTokenStore({ accessToken: "stale", refreshToken: "r1", expiresAt: 1_000 + 30_000 });
    let refreshes = 0;
    const f = fakeFetch((call) => {
      if (call.url.endsWith("/2/oauth2/token")) {
        refreshes += 1;
        return json(refreshBody);
      }
      return json({ data: { id: String(900 + f.calls.length) } }, { status: 201 });
    });
    const x = createXClient({ tokens, clientId: "cid", fetchImpl: f.impl, canPost: () => true, clock });
    await Promise.all([x.reply({ text: "a", inReplyTo: "1" }), x.reply({ text: "b", inReplyTo: "2" })]);
    expect(refreshes).toBe(1);
    const posts = f.calls.filter((c) => c.url.endsWith("/2/tweets"));
    expect(posts.every((c) => c.headers.get("authorization") === "Bearer new-access")).toBe(true);
    // a public client sends no Basic header
    expect(f.calls.find((c) => c.url.endsWith("/oauth2/token"))!.headers.get("authorization")).toBeNull();
  });

  it("a failed refresh surfaces as an error and sends no tweet", async () => {
    const tokens = createMemoryTokenStore({ accessToken: "a", refreshToken: "r", expiresAt: 0 });
    const f = fakeFetch((call) => (call.url.endsWith("/oauth2/token") ? new Response('{"error":"invalid_grant"}', { status: 400 }) : json({ data: { id: "1" } })));
    const x = createXClient({ tokens, clientId: "cid", fetchImpl: f.impl, canPost: () => true, clock: createManualClock(10) });
    await expect(x.reply({ text: "a", inReplyTo: "1" })).rejects.toBeInstanceOf(XApiError);
    expect(f.calls.some((c) => c.url.endsWith("/2/tweets"))).toBe(false);
    expect(tokens.saves).toHaveLength(0);
  });
});

describe("X OAuth helpers (handle binding)", () => {
  it("exchanges an authorization code with PKCE and reads the authenticated user", async () => {
    const f = fakeFetch((call) => (call.url.endsWith("/oauth2/token") ? json({ access_token: "user-at", token_type: "bearer" }) : json({ data: { id: "777", username: "alice" } })));
    const { accessToken } = await exchangeAuthorizationCode({ clientId: "cid", clientSecret: "cs", fetchImpl: f.impl }, { code: "the-code", codeVerifier: "verifier", redirectUri: "https://app.example/cb" });
    expect(accessToken).toBe("user-at");
    const body = new URLSearchParams(f.calls[0]!.body);
    expect(Object.fromEntries(body)).toMatchObject({ grant_type: "authorization_code", code: "the-code", code_verifier: "verifier", redirect_uri: "https://app.example/cb", client_id: "cid" });
    expect(await fetchAuthenticatedUser({ fetchImpl: f.impl }, accessToken)).toEqual({ id: "777", username: "alice" });
    expect(f.calls[1]!.headers.get("authorization")).toBe("Bearer user-at");
  });
});
