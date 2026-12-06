// Handle binding (src/xbot/routes.ts): link an X account and a Hedera wallet so mentions of the bot can trade for this user.
// Plain fetch on purpose: there is no demo fallback here, binding needs the real API.
import { API_URL, ApiClientError } from "./api";
import { authHeaders } from "./owner-key";

export interface BindStatus {
  userId: string;
  xUserId?: string;
  hederaAccount?: string;
  /** Both linked: the X handle can trade. */
  bound: boolean;
}

export interface BindStart {
  state: string;
  authorizeUrl: string;
  /** The exact text the wallet signs. */
  challenge: string;
  expiresAt: string;
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? authHeaders() : { "content-type": "application/json", ...authHeaders() },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    throw new ApiClientError(0, "network_error", `Cannot reach the API at ${API_URL}. Linking needs the API running.`);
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

export const bindApi = {
  status: () => call<BindStatus>("/bind/status"),
  /** Uses the API's X_REDIRECT_URI; without one configured, this app's own /bind/x. */
  start: async (): Promise<BindStart> => {
    try {
      return await call<BindStart>("/bind/x/start", {});
    } catch (err) {
      if (!(err instanceof ApiClientError) || !/redirectUri is required/.test(err.message)) throw err;
      return call<BindStart>("/bind/x/start", { redirectUri: `${window.location.origin}/bind/x` });
    }
  },
  completeX: (state: string, code: string) => call<BindStatus & { xUsername?: string }>("/bind/x/complete", { state, code }),
  wallet: (state: string, accountId: string, signature: string) => call<BindStatus>("/bind/wallet", { state, accountId, signature }),
};

/** The open challenge, kept in this tab across the X sign-in redirect. */
export interface PendingBind {
  state: string;
  challenge: string;
  expiresAt: string;
  xUsername?: string;
}

const KEY = "hunch:bind";
const X_USER_KEY = "hunch:x-user";

/** The X account last linked from this browser (the API only returns its id). */
export function knownXUser(): { id: string; username?: string } | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(X_USER_KEY);
    return raw ? (JSON.parse(raw) as { id: string; username?: string }) : null;
  } catch {
    return null;
  }
}

export function rememberXUser(user: { id: string; username?: string }): void {
  try {
    window.localStorage.setItem(X_USER_KEY, JSON.stringify(user));
  } catch {
    // ignore
  }
}

export function loadPending(): PendingBind | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(KEY);
    const p = raw ? (JSON.parse(raw) as PendingBind) : null;
    if (!p || typeof p.state !== "string" || Date.parse(p.expiresAt) <= Date.now()) {
      window.sessionStorage.removeItem(KEY);
      return null;
    }
    return p;
  } catch {
    return null;
  }
}

export function savePending(p: PendingBind): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    // storage off: the flow still works within this page
  }
}

export function clearPending(): void {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}
