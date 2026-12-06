import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { BOT_SCOPES, BotAuthError, authorizeBot, botAuthorizeUrl, listenForCallback, parseCallback, receiveCallback, upsertEnv } from "./auth.js";

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

interface FakeX {
  fetchImpl: typeof fetch;
  tokenBodies: URLSearchParams[];
  authHeaders: (string | null)[];
}

function fakeX(options: { scope?: string; refresh?: boolean; userId?: string } = {}): FakeX {
  const tokenBodies: URLSearchParams[] = [];
  const authHeaders: (string | null)[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith("/2/oauth2/token")) {
      tokenBodies.push(new URLSearchParams(String(init?.body)));
      authHeaders.push(headers.get("authorization"));
      return new Response(
        JSON.stringify({
          access_token: "at-1",
          ...(options.refresh === false ? {} : { refresh_token: "rt-1" }),
          expires_in: 7200,
          token_type: "bearer",
          scope: options.scope ?? "tweet.read tweet.write users.read offline.access",
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/2/users/me")) {
      expect(headers.get("authorization")).toBe("Bearer at-1");
      return new Response(JSON.stringify({ data: { id: options.userId ?? "999", username: "HunchOnHedera" } }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, tokenBodies, authHeaders };
}

const REDIRECT = "http://localhost:3000/bind/x";

/** Plays the user: approves at X and hands back the redirect for the state in the authorize URL. */
const approve = (code = "the-code") => async (authorizeUrl: string, state: string) => {
  expect(new URL(authorizeUrl).searchParams.get("state")).toBe(state);
  return `${REDIRECT}?state=${state}&code=${code}`;
};

describe("botAuthorizeUrl", () => {
  it("asks for posting and refresh scopes with PKCE S256", () => {
    const url = new URL(botAuthorizeUrl({ clientId: "cid", redirectUri: REDIRECT, state: "s1", codeChallenge: "ch" }));
    expect(url.origin + url.pathname).toBe("https://x.com/i/oauth2/authorize");
    expect(url.searchParams.get("scope")).toBe("tweet.read tweet.write users.read offline.access");
    expect(url.searchParams.get("scope")?.split(" ")).toEqual([...BOT_SCOPES]);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe("ch");
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("response_type")).toBe("code");
  });
});

describe("parseCallback", () => {
  it("reads the code from a full address or a bare query", () => {
    expect(parseCallback(`  ${REDIRECT}?state=s1&code=abc  `, "s1")).toBe("abc");
    expect(parseCallback("?state=s1&code=abc", "s1")).toBe("abc");
    expect(parseCallback("state=s1&code=abc#_", "s1")).toBe("abc");
  });

  it("rejects another login's state, a missing code and X errors", () => {
    expect(() => parseCallback(`${REDIRECT}?state=old&code=abc`, "s1")).toThrow(/different login/);
    expect(() => parseCallback(`${REDIRECT}?state=s1`, "s1")).toThrow(/no code/);
    expect(() => parseCallback(`${REDIRECT}?state=s1&error=access_denied&error_description=User+denied`, "s1")).toThrow(/access_denied \(User denied\)/);
    expect(() => parseCallback("   ", "s1")).toThrow(BotAuthError);
  });
});

describe("upsertEnv", () => {
  it("replaces every live assignment, keeps comments and other lines, appends missing keys", () => {
    const before = ["# X_USER_ACCESS_TOKEN=commented", "A=1", "X_USER_ACCESS_TOKEN=", "export X_USER_ACCESS_TOKEN=dup", "B=2"].join("\n");
    const after = upsertEnv(before, { X_USER_ACCESS_TOKEN: "at", X_USER_REFRESH_TOKEN: "rt" });
    expect(after).toBe(["# X_USER_ACCESS_TOKEN=commented", "A=1", "X_USER_ACCESS_TOKEN=at", "X_USER_ACCESS_TOKEN=at", "B=2", "X_USER_REFRESH_TOKEN=rt", ""].join("\n"));
  });

  it("keeps CRLF line endings and handles an empty file", () => {
    expect(upsertEnv("A=1\r\nX_USER_REFRESH_TOKEN=old\r\n", { X_USER_REFRESH_TOKEN: "new" })).toBe("A=1\r\nX_USER_REFRESH_TOKEN=new\r\n");
    expect(upsertEnv("", { K: "v" })).toBe("K=v\n");
  });
});

describe("authorizeBot", () => {
  it("exchanges the code with the PKCE verifier and returns the bot's token pair", async () => {
    const x = fakeX();
    let challenge = "";
    const result = await authorizeBot({
      app: { clientId: "cid", clientSecret: "csecret", fetchImpl: x.fetchImpl },
      redirectUri: REDIRECT,
      botUserId: "999",
      receive: async (authorizeUrl, state) => {
        challenge = new URL(authorizeUrl).searchParams.get("code_challenge") ?? "";
        return approve()(authorizeUrl, state);
      },
    });
    expect(result).toMatchObject({ accessToken: "at-1", refreshToken: "rt-1", expiresIn: 7200, user: { id: "999", username: "HunchOnHedera" } });
    expect(result.scopes).toContain("tweet.write");
    const body = x.tokenBodies[0]!;
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("the-code");
    expect(body.get("redirect_uri")).toBe(REDIRECT);
    expect(createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url")).toBe(challenge);
    expect(x.authHeaders[0]).toBe(`Basic ${Buffer.from("cid:csecret").toString("base64")}`);
  });

  it("refuses a login as another account", async () => {
    const x = fakeX({ userId: "123" });
    await expect(authorizeBot({ app: { clientId: "cid", fetchImpl: x.fetchImpl }, redirectUri: REDIRECT, botUserId: "999", receive: approve() })).rejects.toThrow(/not the bot account.*nothing was saved/);
  });

  it("refuses a token without tweet.write or without a refresh token", async () => {
    const readOnly = fakeX({ scope: "tweet.read users.read offline.access" });
    await expect(authorizeBot({ app: { clientId: "cid", fetchImpl: readOnly.fetchImpl }, redirectUri: REDIRECT, receive: approve() })).rejects.toThrow(/Read and write/);
    const noRefresh = fakeX({ refresh: false });
    await expect(authorizeBot({ app: { clientId: "cid", fetchImpl: noRefresh.fetchImpl }, redirectUri: REDIRECT, receive: approve() })).rejects.toThrow(/offline\.access/);
  });

  it("stops before the exchange when the redirect carries an X error", async () => {
    const x = fakeX();
    await expect(
      authorizeBot({ app: { clientId: "cid", fetchImpl: x.fetchImpl }, redirectUri: REDIRECT, receive: async (_u, state) => `${REDIRECT}?state=${state}&error=access_denied` }),
    ).rejects.toThrow(/access_denied/);
    expect(x.tokenBodies).toHaveLength(0);
  });
});

describe("listenForCallback", () => {
  it("resolves with the redirect that carries the state and 404s anything else", async () => {
    const port = await freePort();
    const redirect = `http://127.0.0.1:${port}/bind/x`;
    const listener = await listenForCallback(redirect, "s1");
    expect(listener?.listening).toEqual([`127.0.0.1:${port}`]);
    try {
      expect((await fetch(`${redirect}?state=other&code=c`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/elsewhere?state=s1&code=c`)).status).toBe(404);
      const ok = await fetch(`${redirect}?state=s1&code=c`);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain("Bot authorized");
      expect(await listener!.result).toBe(`${redirect}?state=s1&code=c`);
    } finally {
      await listener?.close();
    }
  });

  it("backs off when the port is taken or the address is not local", async () => {
    const port = await freePort();
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(port, "127.0.0.1", () => resolve()));
    try {
      expect(await listenForCallback(`http://127.0.0.1:${port}/bind/x`, "s1")).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
    expect(await listenForCallback("https://app.example/bind/x", "s1")).toBeUndefined();
  });
});

describe("receiveCallback", () => {
  it("takes a pasted address when nothing can listen", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let printed = "";
    output.on("data", (chunk) => (printed += String(chunk)));
    const pending = receiveCallback({ authorizeUrl: "https://x.com/i/oauth2/authorize?x=1", state: "s1", redirectUri: "https://app.example/bind/x", input, output });
    input.write("\n");
    input.write("https://app.example/bind/x?state=s1&code=c\n");
    await expect(pending).resolves.toBe("https://app.example/bind/x?state=s1&code=c");
    expect(printed).toContain("https://x.com/i/oauth2/authorize?x=1");
    expect(printed).toContain("BOT account");
  });

  it("takes the listener's redirect and closes the port", async () => {
    const port = await freePort();
    const redirect = `http://127.0.0.1:${port}/cb`;
    const input = new PassThrough();
    const pending = receiveCallback({ authorizeUrl: "https://x.com/i/oauth2/authorize", state: "s1", redirectUri: redirect, input, output: new PassThrough() });
    for (let i = 0; i < 50; i++) {
      try {
        await fetch(`${redirect}?state=s1&code=c`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    await expect(pending).resolves.toBe(`${redirect}?state=s1&code=c`);
    await expect(fetch(`${redirect}?state=s1&code=c`)).rejects.toThrow();
  });

  it("times out", async () => {
    await expect(
      receiveCallback({ authorizeUrl: "u", state: "s1", redirectUri: "https://app.example/cb", input: new PassThrough(), output: new PassThrough(), waitMs: 20 }),
    ).rejects.toThrow(/timed out/);
  });
});
