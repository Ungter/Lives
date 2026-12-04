// fetch with a timeout and bounded retries (network errors, 429, 5xx), plus a zod-validated JSON helper.
import type { z } from "zod";
import { redactString } from "./log.js";

export interface HttpOptions extends Omit<RequestInit, "signal"> {
  /** Per-attempt timeout. Default 15s. */
  timeoutMs?: number;
  /** Retries after the first attempt. Default 2. */
  retries?: number;
  /** Base backoff; doubles each retry with jitter. Default 300ms. */
  retryDelayMs?: number;
  /** Extra status codes worth retrying (429 and 5xx always are). */
  retryStatuses?: number[];
  signal?: AbortSignal;
  /** Injection points for tests. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly body: string;
  constructor(status: number, url: string, body: string) {
    super(`HTTP ${status} for ${redactString(url)}`);
    this.name = "HttpError";
    this.status = status;
    this.url = redactString(url);
    this.body = body.slice(0, 2000);
  }
}

export class HttpTimeoutError extends Error {
  constructor(url: string, ms: number) {
    super(`Timed out after ${ms}ms: ${redactString(url)}`);
    this.name = "HttpTimeoutError";
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function retryAfterMs(res: Response): number | undefined {
  const header = res.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, 30_000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.min(Math.max(date - Date.now(), 0), 30_000);
}

/** Returns the Response of the first attempt that is not retryable; throws HttpError only via fetchJson/fetchText. */
export async function fetchWithRetry(url: string, options: HttpOptions = {}): Promise<Response> {
  const {
    timeoutMs = 15_000,
    retries = 2,
    retryDelayMs = 300,
    retryStatuses = [],
    signal,
    fetchImpl = fetch,
    sleep = defaultSleep,
    ...init
  } = options;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const res = await fetchImpl(url, { ...init, signal: combined });
      const retryable = res.status === 429 || res.status >= 500 || retryStatuses.includes(res.status);
      if (!retryable || attempt === retries) return res;
      const wait = retryAfterMs(res) ?? retryDelayMs * 2 ** attempt * (0.75 + Math.random() * 0.5);
      await res.body?.cancel().catch(() => undefined);
      await sleep(wait);
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = timeout.aborted ? new HttpTimeoutError(url, timeoutMs) : err;
      if (attempt === retries) throw lastError;
      await sleep(retryDelayMs * 2 ** attempt * (0.75 + Math.random() * 0.5));
    }
  }
  throw lastError ?? new Error("unreachable");
}

export async function fetchText(url: string, options: HttpOptions = {}): Promise<string> {
  const res = await fetchWithRetry(url, options);
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, url, text);
  return text;
}

/** GET/POST JSON; validates with `schema` when given (ZodError on mismatch). */
export async function fetchJson<T = unknown>(
  url: string,
  options: HttpOptions & { schema?: z.ZodType<T, z.ZodTypeDef, unknown> } = {},
): Promise<T> {
  const { schema, ...rest } = options;
  const headers = new Headers(rest.headers);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  const text = await fetchText(url, { ...rest, headers });
  const json: unknown = text.length === 0 ? null : JSON.parse(text);
  return schema ? schema.parse(json) : (json as T);
}
