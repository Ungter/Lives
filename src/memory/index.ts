// STUB (lane C, M9): replaced by profile storage and hybrid-retrieval memory.
import type { Db } from "../db/client.js";
import type { Clock, Embeddings } from "../shared/ports.js";
import type { Memory, MemoryInput, Profile, RetrieveQuery, ScoredMemory } from "../shared/schemas.js";

export interface MemoryDeps {
  db: Db;
  embeddings: Embeddings;
  clock?: Clock;
}

/** Profile row for the user, or defaultProfile(userId) when none is saved. */
export function getProfile(db: Db, userId: string): Promise<Profile> {
  throw new Error(`not implemented: lane C (memory) getProfile(${userId}, ${typeof db})`);
}

/** Upserts the profile (creating the user row if needed) and bumps `version`. Hard-rule changes need an ownerSig. */
export function saveProfile(db: Db, profile: Profile): Promise<Profile> {
  throw new Error(`not implemented: lane C (memory) saveProfile(${profile.userId}, ${typeof db})`);
}

/** Embeds and stores a memory; `supersedes` sets valid_to on the replaced rows. untrusted_source is never promoted to rules. */
export function remember(deps: MemoryDeps, input: MemoryInput): Promise<Memory> {
  throw new Error(`not implemented: lane C (memory) remember(${input.kind}, ${typeof deps})`);
}

/** alpha*BM25 + beta*cosine + gamma*recency + delta*outcome, filtered to valid_to IS NULL. */
export function retrieve(deps: MemoryDeps, query: RetrieveQuery): Promise<ScoredMemory[]> {
  throw new Error(`not implemented: lane C (memory) retrieve(${query.userId}, ${typeof deps})`);
}
