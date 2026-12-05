// Stored memory diffs (S5): rows of memory_diffs as typed records, the git-style rendering, and owner confirmation of the
// hard-rule profile proposals. The nightly job that creates them is consolidate.ts.
import { z } from "zod";
import type { Db, Queryable } from "../db/client.js";
import { systemClock } from "../lib/clock.js";
import type { Clock } from "../shared/ports.js";
import {
  MemoryDiffSchema,
  ProfileSchema,
  type MemoryDiff,
  type ProfileChange,
  type ProfileChangeField,
  type Sha256,
} from "../shared/schemas.js";
import { HARD_RULE_FIELDS, OwnerConfirmationRequired, getProfile, saveProfile, type HardRuleField } from "./profile.js";

/** Profile fields the nightly job may change directly (soft preferences). Everything else in ProfileChangeField is a proposal. */
export const DIRECT_PROFILE_FIELDS = ["preferredVenues", "trimPct"] as const satisfies readonly ProfileChangeField[];
/** Hard rules plus the trim/exit thresholds: changing them needs the owner's confirmation. */
export const PROPOSAL_PROFILE_FIELDS = [...HARD_RULE_FIELDS, "tauTrim", "tauExit"] as const satisfies readonly ProfileChangeField[];

export const isProposalField = (field: ProfileChangeField): boolean => !(DIRECT_PROFILE_FIELDS as readonly string[]).includes(field);

export interface Rejection {
  section: "added" | "updated" | "superseded" | "pruned" | "profileChanges";
  index: number;
  reason: string;
}

export interface ItemResult {
  status: "applied" | "skipped" | "pending";
  memoryId?: string;
  reason?: string;
}

export interface DiffResult {
  /** Items the deterministic checks dropped before storing (not part of the hash). */
  rejected: Rejection[];
  /** Per item ("added:0", "updated:1", "profile:preferredVenues"): what happened when applying. */
  items: Record<string, ItemResult>;
  hcs?: { topicId: string; seq: number; dryRun: boolean };
}

export interface DiffRecord {
  id: string;
  userId: string;
  day: string | null;
  hash: Sha256;
  diff: MemoryDiff;
  result: DiffResult;
  hcsSeq: number | null;
  appliedAt: string | null;
  confirmedAt: string | null;
  createdAt: string;
  /** Hard-rule profile changes waiting for the owner (empty once confirmed). */
  proposals: ProfileChange[];
  pendingConfirmation: boolean;
}

export class MemoryDiffError extends Error {
  constructor(
    readonly code: "not_found" | "conflict" | "invalid" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "MemoryDiffError";
  }
}

const ResultSchema = z
  .object({
    rejected: z.array(z.object({ section: z.string(), index: z.number(), reason: z.string() })).default([]),
    items: z.record(z.object({ status: z.enum(["applied", "skipped", "pending"]), memoryId: z.string().optional(), reason: z.string().optional() })).default({}),
    hcs: z.object({ topicId: z.string(), seq: z.number(), dryRun: z.boolean() }).optional(),
  })
  .passthrough();

export interface DiffRow {
  id: string;
  user_id: string;
  day: string | null;
  diff: unknown;
  hash: string;
  hcs_seq: string | null;
  applied_at: Date | null;
  confirmed_at: Date | null;
  created_at: Date;
  result: unknown;
}

export const DIFF_COLUMNS = `id::text AS id, user_id, to_char(day, 'YYYY-MM-DD') AS day, diff, hash, hcs_seq::text AS hcs_seq, applied_at, confirmed_at, created_at, result`;

export const proposalsOf = (diff: MemoryDiff): ProfileChange[] => diff.profileChanges.filter((c) => isProposalField(c.field));

export function rowToRecord(row: DiffRow): DiffRecord {
  const diff = MemoryDiffSchema.parse(row.diff);
  const result = ResultSchema.parse(row.result ?? {}) as DiffResult;
  const proposals = row.confirmed_at ? [] : proposalsOf(diff);
  return {
    id: row.id,
    userId: row.user_id,
    day: row.day,
    hash: row.hash as Sha256,
    diff,
    result,
    hcsSeq: row.hcs_seq === null ? null : Number(row.hcs_seq),
    appliedAt: row.applied_at ? row.applied_at.toISOString() : null,
    confirmedAt: row.confirmed_at ? row.confirmed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    proposals,
    pendingConfirmation: proposals.length > 0,
  };
}

export async function getDiff(db: Queryable, userId: string, id: string): Promise<DiffRecord | undefined> {
  if (!/^\d{1,18}$/.test(id)) return undefined;
  const res = await db.query<DiffRow>(`SELECT ${DIFF_COLUMNS} FROM memory_diffs WHERE user_id = $1 AND id = $2::bigint`, [userId, id]);
  return res.rows[0] ? rowToRecord(res.rows[0]) : undefined;
}

export async function getDiffByDay(db: Queryable, userId: string, day: string): Promise<DiffRecord | undefined> {
  const res = await db.query<DiffRow>(`SELECT ${DIFF_COLUMNS} FROM memory_diffs WHERE user_id = $1 AND day = $2::date`, [userId, day]);
  return res.rows[0] ? rowToRecord(res.rows[0]) : undefined;
}

/** Newest first. `pending` keeps only diffs that still wait for owner confirmation. */
export async function listDiffs(db: Queryable, userId: string, options: { limit?: number; pending?: boolean } = {}): Promise<DiffRecord[]> {
  const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50)));
  const res = await db.query<DiffRow>(`SELECT ${DIFF_COLUMNS} FROM memory_diffs WHERE user_id = $1 ORDER BY id DESC LIMIT $2`, [userId, options.pending ? 200 : limit]);
  const records = res.rows.map(rowToRecord);
  return (options.pending ? records.filter((r) => r.pendingConfirmation) : records).slice(0, limit);
}

// ---------------------------------------------------------------------------
// Rendering (git-diff-like text)
// ---------------------------------------------------------------------------

const one = (text: string): string => text.replace(/\s+/g, " ").trim();
const show = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));
const shortId = (id: string): string => id.slice(0, 8);

/** Plain-text diff of the user's valid memories and profile: `-` lines go away, `+` lines are new, `!` marks what did not apply. */
export function renderDiff(record: Pick<DiffRecord, "userId" | "day" | "hash" | "diff" | "result" | "hcsSeq" | "appliedAt" | "confirmedAt">): string {
  const { diff, result } = record;
  const status = (key: string): string => {
    const item = result.items[key];
    return item && item.status === "skipped" ? `  ! skipped: ${item.reason ?? "no reason"}` : "";
  };
  const lines: string[] = [
    `diff --memory a/${record.userId} b/${record.userId}${record.day ? `  day ${record.day}` : ""}`,
    `hash ${record.hash}${record.hcsSeq !== null ? `  hcs seq ${record.hcsSeq}${result.hcs?.dryRun ? " (dry-run)" : ""}` : "  hcs not published"}`,
    `state ${record.appliedAt ? "applied" : "not applied"}${proposalsOf(diff).length > 0 ? (record.confirmedAt ? ", proposals confirmed" : ", proposals pending owner confirmation") : ""}`,
  ];
  if (diff.added.length > 0) {
    lines.push(`@@ added (${diff.added.length}) @@`);
    diff.added.forEach((a, i) => {
      const meta = [a.provenance, `c=${a.confidence.toFixed(2)}`, ...(a.outcome !== undefined ? [`outcome=${a.outcome >= 0 ? "+" : ""}${a.outcome.toFixed(2)}`] : []), ...(a.takeId ? [`take=${a.takeId.slice(0, 10)}`] : [])];
      lines.push(`+ ${a.kind} [${meta.join(" ")}] ${one(a.text)}${status(`added:${i}`)}`);
    });
  }
  if (diff.updated.length > 0) {
    lines.push(`@@ updated (${diff.updated.length}) @@`);
    diff.updated.forEach((u, i) => {
      lines.push(`- ${shortId(u.id)} ${one(u.before ?? "(text not recorded)")}`);
      lines.push(`+ ${shortId(u.id)}→ ${one(u.text)}${u.reason ? `  # ${one(u.reason)}` : ""}${status(`updated:${i}`)}`);
    });
  }
  for (const section of ["superseded", "pruned"] as const) {
    const items = diff[section];
    if (items.length === 0) continue;
    lines.push(`@@ ${section} (${items.length}) @@`);
    items.forEach((r, i) => lines.push(`- ${shortId(r.id)} ${one(r.before ?? "(text not recorded)")}${r.reason ? `  # ${one(r.reason)}` : ""}${status(`${section}:${i}`)}`));
  }
  if (diff.profileChanges.length > 0) {
    lines.push(`@@ profile (${diff.profileChanges.length}; hard rules and thresholds need owner confirmation) @@`);
    for (const c of diff.profileChanges) {
      const proposal = isProposalField(c.field);
      lines.push(`- ${c.field}: ${c.current === undefined ? "(unknown)" : show(c.current)}`);
      const tag = proposal ? (record.confirmedAt ? "  # confirmed" : "  # PROPOSAL (not applied)") : "";
      lines.push(`+ ${c.field}: ${show(c.value)}${c.reason ? `  # ${one(c.reason)}` : ""}${tag}${status(`profile:${c.field}`)}`);
    }
  }
  if (result.rejected.length > 0) {
    lines.push(`@@ rejected by checks (${result.rejected.length}) @@`);
    for (const r of result.rejected) lines.push(`! ${r.section}[${r.index}] ${one(r.reason)}`);
  }
  if (lines.length === 3) lines.push("(no changes)");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Owner confirmation
// ---------------------------------------------------------------------------

export interface ConfirmDeps {
  db: Db;
  clock?: Clock;
}

/**
 * Applies the hard-rule proposals of a stored diff to the profile. Requires `ownerSig` (presence only, like profile hard-rule
 * saves: signature verification belongs to the approval flow); without it OwnerConfirmationRequired is thrown and nothing changes.
 * Confirming twice returns the stored record.
 */
export async function confirmDiff(deps: ConfirmDeps, userId: string, id: string, ownerSig: string | undefined): Promise<DiffRecord> {
  const record = await getDiff(deps.db, userId, id);
  if (!record) throw new MemoryDiffError("not_found", `memory diff ${id} not found`);
  if (record.confirmedAt) return record;
  const proposals = record.proposals;
  if (proposals.length === 0) throw new MemoryDiffError("conflict", "this diff has no hard-rule proposals to confirm");
  if (!ownerSig?.trim()) throw new OwnerConfirmationRequired(proposals.map((p) => p.field).filter((f): f is HardRuleField => (HARD_RULE_FIELDS as readonly string[]).includes(f)));
  const current = await getProfile(deps.db, userId);
  let next;
  try {
    next = ProfileSchema.parse({ ...current, ...Object.fromEntries(proposals.map((p) => [p.field, p.value])), ownerSig: ownerSig.trim() });
    await saveProfile(deps.db, next);
  } catch (err) {
    if (err instanceof z.ZodError || err instanceof RangeError) throw new MemoryDiffError("invalid", `proposals no longer valid: ${err.message}`);
    throw err;
  }
  const now = new Date((deps.clock ?? systemClock).now());
  await deps.db.query("UPDATE memory_diffs SET confirmed_at = $3, owner_sig = $4 WHERE user_id = $1 AND id = $2::bigint AND confirmed_at IS NULL", [userId, id, now, ownerSig.trim()]);
  return (await getDiff(deps.db, userId, id))!;
}
