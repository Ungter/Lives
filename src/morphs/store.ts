// Morph persistence (migration 037): one row per take. The pg store is the real one; the memory store backs route tests and demos.
import type { Queryable } from "../db/client.js";
import { MorphSchema, type Morph } from "./schema.js";

export interface MorphStore {
  get(takeId: string): Promise<Morph | undefined>;
  /** Inserts or replaces the take's morph (the caller sets revision / timestamps). */
  put(morph: Morph): Promise<void>;
}

interface MorphRow {
  take_id: string;
  user_id: string;
  version: number;
  generator: "llm" | "template";
  spec: Record<string, unknown>;
  revision: number;
  created_at: Date;
  updated_at: Date;
}

/** Splits a morph into its columns and its jsonb spec (everything that is not a column). */
function specOf(morph: Morph): Record<string, unknown> {
  const { v: _v, takeId: _t, userId: _u, generator: _g, revision: _r, createdAt: _c, updatedAt: _up, ...spec } = morph;
  return spec;
}

function fromRow(row: MorphRow): Morph | undefined {
  const parsed = MorphSchema.safeParse({
    ...row.spec,
    v: row.version,
    takeId: row.take_id,
    userId: row.user_id,
    generator: row.generator,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  });
  // A row written by a newer schema version (or edited by hand) is treated as absent: the service rebuilds it.
  return parsed.success ? parsed.data : undefined;
}

export function createPgMorphStore(db: Queryable): MorphStore {
  return {
    async get(takeId) {
      const { rows } = await db.query<MorphRow>("SELECT * FROM morphs WHERE take_id = $1", [takeId]);
      return rows[0] ? fromRow(rows[0]) : undefined;
    },
    async put(morph) {
      const valid = MorphSchema.parse(morph);
      await db.query(
        `INSERT INTO morphs (take_id, user_id, version, generator, spec, revision, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
         ON CONFLICT (take_id) DO UPDATE SET user_id = EXCLUDED.user_id, version = EXCLUDED.version, generator = EXCLUDED.generator,
           spec = EXCLUDED.spec, revision = EXCLUDED.revision, updated_at = EXCLUDED.updated_at`,
        [valid.takeId, valid.userId, valid.v, valid.generator, JSON.stringify(specOf(valid)), valid.revision, valid.createdAt, valid.updatedAt],
      );
    },
  };
}

export interface MemoryMorphStore extends MorphStore {
  readonly morphs: Map<string, Morph>;
}

export function createMemoryMorphStore(): MemoryMorphStore {
  const morphs = new Map<string, Morph>();
  return {
    morphs,
    async get(takeId) {
      const m = morphs.get(takeId);
      return m ? structuredClone(m) : undefined;
    },
    async put(morph) {
      morphs.set(morph.takeId, structuredClone(MorphSchema.parse(morph)));
    },
  };
}
