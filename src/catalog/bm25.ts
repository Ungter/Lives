// Small Okapi BM25 implementation for catalog keyword lookup (PROPOSAL 6.2: BM25, not embeddings, so off-topic names are not retrieved).

export interface Bm25Doc<T> {
  item: T;
  /** Field texts; a field listed with weight w counts its terms w times. */
  fields: Array<{ text: string; weight?: number }>;
}

export interface Bm25Hit<T> {
  item: T;
  score: number;
}

export interface Bm25Options {
  k1?: number;
  b?: number;
}

const STOP = new Set(["the", "a", "an", "of", "and", "or", "to", "in", "on", "for", "is", "it", "my", "i", "me", "with", "that", "this"]);

/** Lowercase alphanumeric tokens; drops stop words and one-letter noise (keeps digits). */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOP.has(raw)) continue;
    if (raw.length === 1 && !/\d/.test(raw)) continue;
    out.push(raw);
  }
  return out;
}

export interface Bm25Index<T> {
  readonly size: number;
  search(query: string, limit?: number): Bm25Hit<T>[];
}

export function createBm25<T>(docs: readonly Bm25Doc<T>[], options: Bm25Options = {}): Bm25Index<T> {
  const k1 = options.k1 ?? 1.5;
  const b = options.b ?? 0.75;
  const termFreqs: Array<Map<string, number>> = [];
  const lengths: number[] = [];
  const docFreq = new Map<string, number>();

  for (const doc of docs) {
    const tf = new Map<string, number>();
    let length = 0;
    for (const field of doc.fields) {
      const weight = Math.max(1, Math.round(field.weight ?? 1));
      for (const token of tokenize(field.text)) {
        tf.set(token, (tf.get(token) ?? 0) + weight);
        length += weight;
      }
    }
    termFreqs.push(tf);
    lengths.push(length);
    for (const token of tf.keys()) docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
  }

  const n = docs.length;
  const avgLength = n === 0 ? 0 : lengths.reduce((s, l) => s + l, 0) / n;

  return {
    size: n,
    search(query, limit = 8) {
      const terms = [...new Set(tokenize(query))];
      if (terms.length === 0 || n === 0) return [];
      const hits: Bm25Hit<T>[] = [];
      for (let i = 0; i < n; i++) {
        const tf = termFreqs[i]!;
        const len = lengths[i]!;
        let score = 0;
        for (const term of terms) {
          const f = tf.get(term);
          if (!f) continue;
          const df = docFreq.get(term) ?? 0;
          // BM25+ style idf, never negative.
          const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
          const norm = avgLength === 0 ? 1 : 1 - b + b * (len / avgLength);
          score += idf * ((f * (k1 + 1)) / (f + k1 * norm));
        }
        if (score > 0) hits.push({ item: docs[i]!.item, score });
      }
      hits.sort((a, c) => c.score - a.score);
      return hits.slice(0, Math.max(0, limit));
    },
  };
}
