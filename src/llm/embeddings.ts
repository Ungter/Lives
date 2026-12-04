// Embeddings port implementations: OpenRouter (Gemini Embedding 2 at 1,536 dims) and a deterministic fake for tests.
import { createHash } from "node:crypto";
import { z } from "zod";
import { EnvError, type Env } from "../config/env.js";
import { fetchJson, type HttpOptions } from "../lib/http.js";
import type { Embeddings } from "../shared/ports.js";

const OPENROUTER_EMBEDDINGS_URL = "https://openrouter.ai/api/v1/embeddings";
/** OpenRouter accepts an array input; keep batches modest. */
const MAX_BATCH = 64;

const ResponseSchema = z.object({
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()) })),
});

export interface OpenRouterEmbeddingsOptions extends Pick<HttpOptions, "fetchImpl" | "sleep" | "timeoutMs" | "retries"> {
  url?: string;
}

/** POST /api/v1/embeddings with `dimensions` set, verifying the returned vector size matches EMBEDDINGS_DIMENSIONS. */
export function createOpenRouterEmbeddings(env: Env, options: OpenRouterEmbeddingsOptions = {}): Embeddings {
  if (!env.OPENROUTER_API_KEY) throw new EnvError(["OPENROUTER_API_KEY"], ["OPENROUTER_API_KEY is required for embeddings"]);
  const apiKey = env.OPENROUTER_API_KEY;
  const { url = OPENROUTER_EMBEDDINGS_URL, ...http } = options;
  const dimensions = env.EMBEDDINGS_DIMENSIONS;
  return {
    dimensions,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += MAX_BATCH) {
        const batch = texts.slice(i, i + MAX_BATCH);
        const body = await fetchJson(url, {
          ...http,
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model: env.EMBEDDINGS_MODEL, input: batch, dimensions, encoding_format: "float" }),
          schema: ResponseSchema,
        });
        const ordered = [...body.data].sort((a, b) => a.index - b.index);
        if (ordered.length !== batch.length) throw new Error(`embeddings: expected ${batch.length} vectors, got ${ordered.length}`);
        for (const item of ordered) {
          if (item.embedding.length !== dimensions) {
            throw new Error(`embeddings: model returned ${item.embedding.length} dimensions, expected ${dimensions}`);
          }
          out.push(item.embedding);
        }
      }
      return out;
    },
  };
}

/**
 * Deterministic unit vectors from text hashing (token-bag, so texts sharing words have positive cosine similarity).
 * For tests only: no network, no cost.
 */
export function createFakeEmbeddings(dimensions = 1536): Embeddings {
  return {
    dimensions,
    async embed(texts) {
      return texts.map((text) => {
        const vector = new Array<number>(dimensions).fill(0);
        for (const token of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
          const digest = createHash("sha256").update(token).digest();
          for (let k = 0; k < 4; k++) {
            const slot = digest.readUInt16BE(k * 2) % dimensions;
            vector[slot] = (vector[slot] ?? 0) + (digest[8 + k]! % 2 === 0 ? 1 : -1);
          }
        }
        const norm = Math.hypot(...vector);
        return norm === 0 ? vector.map((_, i) => (i === 0 ? 1 : 0)) : vector.map((v) => v / norm);
      });
    },
  };
}
