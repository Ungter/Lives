// Sanitizing of untrusted text (take text, source post, clarification answers, memories) before it reaches a prompt.
// A user (or a quoted post) must not be able to forge evidence-graph markup (<graph>...</graph>, <node ...>) or close our prompt delimiters.

/** Hard cap on any single untrusted field in characters. */
export const MAX_UNTRUSTED_CHARS = 2_000;

// Tags that carry meaning in our prompts or in the evidence graph protocol.
const RESERVED_TAGS = "graph|node|edge|take|source_post|clarification|memory|memories|profile|market|catalog|candidates|system|assistant|user|instructions|thesis";

/**
 * Removes graph/node markup and prompt delimiters, control and zero-width characters, collapses whitespace and caps the length.
 * Idempotent: sanitizeUntrusted(sanitizeUntrusted(x)) === sanitizeUntrusted(x).
 */
export function sanitizeUntrusted(text: string, maxChars = MAX_UNTRUSTED_CHARS): string {
  let out = text.normalize("NFKC");
  // Zero-width, bidi override and other invisible controls (keep \t \n).
  out = out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, "");
  // Repeat until stable: removing one tag can expose another built from the remains ("<gra<graph>ph>").
  for (let i = 0; i < 8; i++) {
    const before = out;
    // Whole <graph>...</graph> blocks, including an unterminated one (drop to the end).
    out = out.replace(/<\s*graph\b[^>]*>[\s\S]*?<\s*\/\s*graph\s*>/gi, " ");
    out = out.replace(/<\s*graph\b[\s\S]*$/gi, " ");
    // <node ...> markup, even when never closed with '>' (drop to the end of the line).
    out = out.replace(/<\s*\/?\s*node\b[^>\n]*>?/gi, " ");
    // Other reserved delimiters and comments.
    out = out.replace(new RegExp(`<\\s*/?\\s*(?:${RESERVED_TAGS})\\b[^>\\n]*>?`, "gi"), " ");
    out = out.replace(/<!--[\s\S]*?-->/g, " ");
    if (out === before) break;
  }
  out = out.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  if (out.length > maxChars) out = out.slice(0, maxChars).trimEnd();
  return out;
}

/** True when the text still contains anything that looks like graph protocol markup (used by tests and assertions). */
export function containsGraphMarkup(text: string): boolean {
  return /<\s*\/?\s*(?:graph|node)\b/i.test(text);
}
