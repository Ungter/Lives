// Text helpers of the X bot: cleaning referenced post content before it reaches the thesis compiler, and writing replies that
// never contain a URL (a post with a URL costs 20x a plain reply; the app links to HashScan instead).
import { sanitizeUntrusted } from "../agent/evidence/parse.js";
import { decodeEntities } from "./grammar.js";

export const MAX_REPLY_CHARS = 270;
export const MAX_POST_CHARS = 1_000;

const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
/** Bare domains X turns into links (`hbar.io`, `foo.com/x`). */
const DOMAIN_RE = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|io|org|net|xyz|app|eth|co|ai|dev|finance|gg|fi|me|ly|to|so|sh|info|link|cc|tv|fun|club|live|site|online)\b(?:\/\S*)?/gi;
const INVISIBLE = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

/** Removes URLs and link-looking domains. */
export function stripUrls(text: string): string {
  return text.replace(URL_RE, "").replace(DOMAIN_RE, "").replace(/\s{2,}/g, " ").trim();
}

/**
 * Content of a referenced post as the thesis compiler sees it: HTML entities decoded, untrusted markup stripped, URLs, @handles
 * and control characters removed, whitespace collapsed, bounded. The command line itself is never part of it.
 */
export function cleanPostText(raw: string, max = MAX_POST_CHARS): string {
  const decoded = decodeEntities(raw.normalize("NFKC").replace(INVISIBLE, ""));
  const text = stripUrls(sanitizeUntrusted(decoded))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/@\w{1,15}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** A reply that is safe to post: no URLs, no @mentions (they would notify strangers), one line of at most MAX_REPLY_CHARS. */
export function cleanReply(text: string, max = MAX_REPLY_CHARS): string {
  const clean = stripUrls(text).replace(/@/g, "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** "0xabcdef12" form of a take id used in replies; resolves back through a unique prefix match. */
export function shortId(takeId: string): string {
  return takeId.slice(0, 10);
}

/** Resolves a take reference (full id or prefix) among candidate ids: the unique match, or undefined when absent or ambiguous. */
export function resolveByPrefix(ref: string, ids: readonly string[]): string | undefined {
  const wanted = ref.toLowerCase();
  const hits = ids.filter((id) => id.toLowerCase().startsWith(wanted));
  return hits.length === 1 ? hits[0] : undefined;
}

export function usd(n: number): string {
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  return `${sign}$${abs >= 100 ? abs.toFixed(0) : abs.toFixed(2).replace(/\.00$/, "")}`;
}
