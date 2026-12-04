// <graph> op parsing from the model's own output, and markup stripping for untrusted text (PROPOSAL 6.10 safety rules).
import { GraphOpSchema, type GraphOp } from "../../shared/schemas.js";

/** Zero-width and bidi control characters that could be used to split a tag name. */
const INVISIBLE = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;
/** Control markup an untrusted source must never be able to emit: graph blocks, node markup, our own untrusted fence. */
const CONTROL_TAG = /<\s*\/?\s*(?:graph|node|untrusted)\b[^>\n]*>?/gi;
const GRAPH_BLOCK = /<\s*graph\b[^>]*>[\s\S]*?<\s*\/\s*graph\s*>/gi;
const UNTRUSTED_FENCE = /<untrusted\b[^>]*>[\s\S]*?<\/untrusted>/gi;
const GRAPH_OPEN = /<graph\b[^>]*>([\s\S]*?)<\/graph>/gi;

/** Largest <graph> block we are willing to parse. */
const MAX_BLOCK_CHARS = 100_000;

function canonicalizeMarkup(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "");
}

/**
 * Strips `<graph>` blocks (with their content), stray `<graph`/`<node`/`<untrusted` tags and look-alikes (full-width brackets,
 * zero-width splits, nested tags) from untrusted text. Idempotent. Everything else is preserved.
 */
export function sanitizeUntrusted(text: string): string {
  let current = canonicalizeMarkup(text);
  // Repeat until stable: removing `<gr<graph></graph>aph>` pieces can reveal a new tag.
  for (let i = 0; i < 8; i++) {
    const next = current.replace(GRAPH_BLOCK, "").replace(CONTROL_TAG, "");
    if (next === current) break;
    current = next;
  }
  return current;
}

/** Wraps untrusted text in a labelled fence after sanitizing it. `parseGraphOps` ignores anything inside the fence. */
export function wrapUntrusted(text: string, source: string): string {
  const label = source.replace(/[^A-Za-z0-9:._/-]/g, "_").slice(0, 80);
  return `<untrusted source="${label}">\n${sanitizeUntrusted(text)}\n</untrusted>`;
}

function coerceOps(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  if (json && typeof json === "object") {
    const ops = (json as { ops?: unknown }).ops;
    if (Array.isArray(ops)) return ops;
    return [json];
  }
  return [];
}

/**
 * Extracts `<graph>[...]</graph>` blocks from the model's OWN output. The block holds a JSON array of ops (or `{ "ops": [...] }`, or one op).
 * Invalid ops and blocks are dropped silently. Anything inside an `<untrusted>` fence is ignored, so quoted posts cannot inject ops.
 */
export function parseGraphOps(modelOutput: string): GraphOp[] {
  const text = canonicalizeMarkup(modelOutput).replace(UNTRUSTED_FENCE, "");
  const ops: GraphOp[] = [];
  for (const match of text.matchAll(GRAPH_OPEN)) {
    const body = (match[1] ?? "").trim();
    if (body.length === 0 || body.length > MAX_BLOCK_CHARS) continue;
    let json: unknown;
    try {
      json = JSON.parse(stripFence(body));
    } catch {
      continue;
    }
    for (const candidate of coerceOps(json)) {
      const parsed = GraphOpSchema.safeParse(candidate);
      if (parsed.success) ops.push(parsed.data);
    }
  }
  return ops;
}

/** Models sometimes wrap the JSON in a markdown code fence inside the block. */
function stripFence(body: string): string {
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(body);
  return m ? (m[1] ?? body) : body;
}
