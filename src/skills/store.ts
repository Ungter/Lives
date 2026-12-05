// Persistence of macros in the `skills` table (kind 'macro'). The id derives from the owner and the definition hash, so saving the same
// definition twice is one row. Every read recomputes hashJson(definition) and refuses a row whose codehash no longer matches.
import type { Db, Queryable } from "../db/client.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { systemClock } from "../lib/clock.js";
import { hashJson } from "../lib/hash.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { Clock, HcsPublisher } from "../shared/ports.js";
import { MacroError, parseDefinition, type Macro } from "./schema.js";

export interface SkillStoreDeps {
  db: Db;
  /** Publishes SKILL_SAVED on the agent topic. Absent = nothing is published. */
  hcs?: HcsPublisher;
  clock?: Clock;
  logger?: Logger;
}

interface SkillRow {
  id: string;
  user_id: string | null;
  name: string | null;
  codehash: string | null;
  definition: unknown;
  source_take_id: string | null;
  approvals: unknown;
  created_at: Date | string;
  hcs_seq: string | number | null;
}

const COLUMNS = "id, user_id, name, codehash, definition, source_take_id, approvals, created_at, hcs_seq";

export const macroId = (userId: string, codehash: string): string => `macro_${hashJson({ userId, codehash }).slice("sha256:".length, "sha256:".length + 12)}`;

function toMacro(row: SkillRow): Macro {
  const definition = parseDefinition(row.definition);
  if (row.codehash !== hashJson(definition)) throw new MacroError("tampered", `macro ${row.id}: stored definition does not match its code hash`);
  return {
    id: row.id,
    ...(row.user_id ? { userId: row.user_id } : {}),
    name: definition.name,
    ...(definition.description ? { description: definition.description } : {}),
    codehash: row.codehash,
    definition,
    ...(row.source_take_id ? { sourceTakeId: row.source_take_id } : {}),
    approvals: Array.isArray(row.approvals) ? row.approvals : [],
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.hcs_seq !== null ? { hcsSeq: Number(row.hcs_seq) } : {}),
  };
}

export interface SaveMacroInput {
  userId: string;
  /** A MacroDefinition (validated here against the allowlist and the parameter rules). */
  definition: unknown;
  sourceTakeId?: string;
}

/** Validates and stores a macro, then publishes SKILL_SAVED (hash and shape only). Idempotent; a re-save retries a missing publish. */
export async function saveMacro(deps: SkillStoreDeps, input: SaveMacroInput): Promise<Macro> {
  const definition = parseDefinition(input.definition);
  const codehash = hashJson(definition);
  const id = macroId(input.userId, codehash);
  await deps.db.query(
    `INSERT INTO skills (id, kind, codehash, definition, user_id, name, source_take_id) VALUES ($1, 'macro', $2, $3::jsonb, $4, $5, $6)
     ON CONFLICT (id) DO NOTHING`,
    [id, codehash, JSON.stringify(definition), input.userId, definition.name, input.sourceTakeId ?? null],
  );
  const stored = toMacro((await deps.db.query<SkillRow>(`SELECT ${COLUMNS} FROM skills WHERE id = $1`, [id])).rows[0]!);
  return stored.hcsSeq === undefined ? publishSaved(deps, stored) : stored;
}

async function publishSaved(deps: SkillStoreDeps, macro: Macro): Promise<Macro> {
  if (!deps.hcs) return macro;
  const log = deps.logger ?? createLogger("skills");
  try {
    const envelope = buildEnvelope({
      type: "SKILL_SAVED",
      ts: (deps.clock ?? systemClock).now(),
      hashes: { definition: macro.codehash as `sha256:${string}` },
      body: {
        kind: "macro",
        skillId: macro.id,
        name: macro.name,
        parameters: macro.definition.parameters.map((p) => p.name),
        steps: macro.definition.steps.map((s) => `${s.venue}:${s.action}`),
        ...(macro.sourceTakeId ? { sourceTake: macro.sourceTakeId } : {}),
      },
    });
    const res = await deps.hcs.publish(envelope);
    await deps.db.query("UPDATE skills SET hcs_seq = $2 WHERE id = $1", [macro.id, res.seq]);
    return { ...macro, hcsSeq: res.seq };
  } catch (err) {
    log.warn("SKILL_SAVED publish failed; saving the macro again retries it", { skillId: macro.id, err: String(err) });
    return macro;
  }
}

/** The user's macros, newest first. Rows that fail validation are skipped (and logged), never returned half-trusted. */
export async function listMacros(db: Queryable, userId: string, options: { limit?: number; logger?: Logger } = {}): Promise<Macro[]> {
  const res = await db.query<SkillRow>(`SELECT ${COLUMNS} FROM skills WHERE kind = 'macro' AND user_id = $1 ORDER BY created_at DESC, id LIMIT $2`, [userId, options.limit ?? 100]);
  const out: Macro[] = [];
  for (const row of res.rows) {
    try {
      out.push(toMacro(row));
    } catch (err) {
      (options.logger ?? createLogger("skills")).warn("skipping an invalid macro row", { skillId: row.id, err: String(err) });
    }
  }
  return out;
}

export async function getMacro(db: Queryable, userId: string, id: string): Promise<Macro | undefined> {
  const res = await db.query<SkillRow>(`SELECT ${COLUMNS} FROM skills WHERE kind = 'macro' AND id = $1 AND user_id = $2`, [id, userId]);
  return res.rows[0] ? toMacro(res.rows[0]) : undefined;
}
