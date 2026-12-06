// Bot login (npm run xbot:auth): one OAuth 2.0 authorization-code + PKCE login AS THE BOT ACCOUNT, producing the
// X_USER_ACCESS_TOKEN / X_USER_REFRESH_TOKEN pair the bot posts with (scopes include tweet.write and offline.access).
// Separate from the handle binding (binding.ts), which only reads. The app (client id/secret) stays on the developer's own account.
// The code comes back either to a short-lived loopback listener at X_REDIRECT_URI or as the redirected address pasted by hand
// (when the port is taken, e.g. by the web app on :3000). A login as any account other than X_BOT_USER_ID is refused.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";
import { registerSecrets } from "../lib/log.js";
import { pkcePair } from "./binding.js";
import { X_AUTHORIZE_URL, exchangeAuthorizationCode, fetchAuthenticatedUser, type OAuthApp, type XUser } from "./client.js";

export const BOT_SCOPES = ["tweet.read", "tweet.write", "users.read", "offline.access"] as const;

/** How long the login waits for the redirect before giving up. */
const WAIT_MS = 10 * 60_000;

export class BotAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BotAuthError";
  }
}

export function botAuthorizeUrl(input: { clientId: string; redirectUri: string; state: string; codeChallenge: string }): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    scope: BOT_SCOPES.join(" "),
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
  });
  return `${X_AUTHORIZE_URL}?${params}`;
}

/** The code from the redirected address (a full URL or just its query string). The state must be this login's. */
export function parseCallback(input: string, expectedState: string): string {
  const text = input.trim();
  if (text.length === 0) throw new BotAuthError("nothing pasted");
  const query = (text.includes("?") ? text.slice(text.indexOf("?") + 1) : text).split("#")[0] ?? "";
  const params = new URLSearchParams(query);
  const error = params.get("error");
  if (error) {
    const description = params.get("error_description");
    throw new BotAuthError(`X refused the authorization: ${error}${description ? ` (${description})` : ""}`);
  }
  const code = params.get("code");
  if (!code) throw new BotAuthError("no code in that address: paste the full address the browser was sent to after approving");
  if (params.get("state") !== expectedState) throw new BotAuthError("that address belongs to a different login attempt: paste the newest one");
  return code;
}

/** Sets KEY=value in .env text: every uncommented assignment of a key is replaced, missing keys are appended, line endings are kept. */
export function upsertEnv(text: string, values: Readonly<Record<string, string>>): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.length > 0 ? text.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lines[i] ?? "")?.[1];
    if (key !== undefined && Object.hasOwn(values, key)) {
      lines[i] = `${key}=${values[key]}`;
      seen.add(key);
    }
  }
  for (const [key, value] of Object.entries(values)) if (!seen.has(key)) lines.push(`${key}=${value}`);
  return lines.join(eol) + eol;
}

export interface CallbackListener {
  /** The full redirected URL of the first request to the redirect path that carries this login's state. */
  result: Promise<string>;
  /** host:port pairs actually listening. */
  listening: string[];
  close(): Promise<void>;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const DONE_PAGE = (ok: boolean): string =>
  `<!doctype html><meta charset="utf-8"><title>X bot login</title><body style="font-family:system-ui;padding:3rem"><h1>${
    ok ? "Bot authorized" : "Authorization not completed"
  }</h1><p>${ok ? "You can close this tab and go back to the terminal." : "Go back to the terminal for details."}</p></body>`;

/**
 * Listens on the redirect URI's port (loopback only) for X's redirect. Undefined when the URI is not a loopback http address
 * or nothing could bind (the port is taken, e.g. by the web app): the caller then relies on a pasted address.
 */
export async function listenForCallback(redirectUri: string, state: string): Promise<CallbackListener | undefined> {
  const target = new URL(redirectUri);
  if (target.protocol !== "http:" || !LOOPBACK.has(target.hostname)) return undefined;
  const port = Number(target.port || 80);
  let settle: (href: string) => void = () => undefined;
  const result = new Promise<string>((resolve) => {
    settle = resolve;
  });
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? "/", redirectUri);
    if (url.pathname !== target.pathname || url.searchParams.get("state") !== state) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found");
      return;
    }
    const ok = !url.searchParams.has("error") && url.searchParams.has("code");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" }).end(DONE_PAGE(ok));
    settle(url.href);
  };
  const hosts = target.hostname === "localhost" ? ["127.0.0.1", "::1"] : [target.hostname.replace(/^\[|\]$/g, "")];
  const servers: Server[] = [];
  const listening: string[] = [];
  for (const host of hosts) {
    const server = createServer(handler);
    const bound = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, host, () => resolve(true));
    });
    if (bound) {
      servers.push(server);
      listening.push(`${host.includes(":") ? `[${host}]` : host}:${port}`);
    }
  }
  if (servers.length === 0) return undefined;
  return {
    result,
    listening,
    close: async () => {
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve) => {
              server.closeAllConnections();
              server.close(() => resolve());
            }),
        ),
      );
    },
  };
}

export interface ReceiveOptions {
  authorizeUrl: string;
  state: string;
  redirectUri: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  waitMs?: number;
}

/** Prints the login link and resolves with the redirected address: from the loopback listener or a pasted line, whichever comes first. */
export async function receiveCallback(options: ReceiveOptions): Promise<string> {
  const out = options.output ?? process.stdout;
  const listener = await listenForCallback(options.redirectUri, options.state);
  out.write(
    [
      "",
      "1. Open this link in a browser that is signed in to X as the BOT account",
      "   (a private window keeps your personal account out of it):",
      "",
      `   ${options.authorizeUrl}`,
      "",
      "2. Click Authorize app.",
      "",
      listener
        ? `Waiting for X to redirect to ${options.redirectUri} (listening on ${listener.listening.join(", ")}).\nIf the browser shows an error page instead, copy its full address and paste it here right away (X codes expire within about 30 s):`
        : `Nothing can listen on ${options.redirectUri} here (port in use or not a local address).\nAfter approving, copy the full address the browser lands on and paste it here right away (X codes expire within about 30 s):`,
      "",
    ].join("\n"),
  );
  const rl = createInterface({ input: options.input ?? process.stdin, terminal: false });
  let timer: NodeJS.Timeout | undefined;
  const pasted = new Promise<string>((resolve, reject) => {
    rl.on("line", (line) => {
      if (line.trim().length > 0) resolve(line);
    });
    rl.on("close", () => reject(new BotAuthError("input closed before X redirected back")));
  });
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BotAuthError("timed out waiting for X to redirect back; run this again")), options.waitMs ?? WAIT_MS);
  });
  pasted.catch(() => undefined);
  timeout.catch(() => undefined);
  try {
    return await Promise.race([pasted, timeout, ...(listener ? [listener.result] : [])]);
  } finally {
    clearTimeout(timer);
    rl.close();
    await listener?.close();
  }
}

export interface BotAuthDeps {
  app: OAuthApp;
  redirectUri: string;
  /** The bot account (X_BOT_USER_ID). A login as any other account is refused and its token discarded. */
  botUserId?: string;
  /** Delivers the redirected address for this login (see receiveCallback). */
  receive(authorizeUrl: string, state: string): Promise<string>;
}

export interface BotAuthResult {
  accessToken: string;
  refreshToken: string;
  expiresIn?: number;
  scopes: string[];
  user: XUser;
}

export async function authorizeBot(deps: BotAuthDeps): Promise<BotAuthResult> {
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(24).toString("base64url");
  const authorizeUrl = botAuthorizeUrl({ clientId: deps.app.clientId, redirectUri: deps.redirectUri, state, codeChallenge: challenge });
  const code = parseCallback(await deps.receive(authorizeUrl, state), state);
  const tokens = await exchangeAuthorizationCode(deps.app, { code, codeVerifier: verifier, redirectUri: deps.redirectUri });
  registerSecrets([tokens.accessToken, tokens.refreshToken]);
  const scopes = (tokens.scope ?? "").split(/\s+/).filter((s) => s.length > 0);
  if (scopes.length > 0 && !scopes.includes("tweet.write")) {
    throw new BotAuthError("X granted no tweet.write: set the app permissions to Read and write (developer portal, User authentication settings) and run this again");
  }
  if (!tokens.refreshToken) throw new BotAuthError("X returned no refresh token (offline.access not granted): run this again and approve every permission");
  const user = await fetchAuthenticatedUser(deps.app, tokens.accessToken);
  if (deps.botUserId && user.id !== deps.botUserId) {
    throw new BotAuthError(
      `that login was @${user.username ?? user.id}, not the bot account (X_BOT_USER_ID ${deps.botUserId}); nothing was saved. Sign in to x.com as the bot (a private window helps) and run this again`,
    );
  }
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    ...(tokens.expiresIn ? { expiresIn: tokens.expiresIn } : {}),
    scopes,
    user,
  };
}
