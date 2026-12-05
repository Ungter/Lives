// Memory consolidation endpoints (S5, backend only): list/inspect the nightly diffs, confirm hard-rule proposals, trigger a run.
//   GET  /memory/diffs[?limit=&pending=1]     summaries, newest first
//   GET  /memory/diffs/:id                    the stored diff plus a git-diff-like text rendering
//   POST /memory/diffs/:id/confirm            { ownerSig } applies the hard-rule proposals (403 owner_signature_required without it)
//   POST /memory/consolidate                  { day?, dry? } manual trigger; idempotent per user and UTC day
import type { Context, Hono } from "hono";
import { z, type ZodType, type ZodTypeDef } from "zod";
import type { ConsolidationDeps, ConsolidationOutcome } from "../memory/consolidate.js";
import { consolidate } from "../memory/consolidate.js";
import { MemoryDiffError, confirmDiff, getDiff, listDiffs, renderDiff, isProposalField, type DiffRecord } from "../memory/diffs.js";
import { OwnerConfirmationRequired } from "../memory/profile.js";
import { ApiError, invalid, notFound, zodDetails } from "./errors.js";

/** The consolidation service the routes call (injectable: tests use a fake, the default is built from ConsolidationDeps). */
export interface MemoryApi {
  consolidate(userId: string, options: { day?: string; dry?: boolean }): Promise<ConsolidationOutcome>;
  list(userId: string, options: { limit?: number; pending?: boolean }): Promise<DiffRecord[]>;
  get(userId: string, id: string): Promise<DiffRecord | undefined>;
  confirm(userId: string, id: string, ownerSig: string | undefined): Promise<DiffRecord>;
}

export function createMemoryApi(deps: ConsolidationDeps): MemoryApi {
  return {
    consolidate: (userId, options) => consolidate(deps, { userId, ...options }),
    list: (userId, options) => listDiffs(deps.db, userId, options),
    get: (userId, id) => getDiff(deps.db, userId, id),
    confirm: (userId, id, ownerSig) => confirmDiff(deps, userId, id, ownerSig),
  };
}

const ConsolidateBodySchema = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD").optional(), dry: z.boolean().optional() }).strict();
const ConfirmBodySchema = z.object({ ownerSig: z.string().max(4_096).optional() }).strict();
const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  pending: z.enum(["1", "true", "0", "false"]).optional(),
});

async function body<T>(c: Context, schema: ZodType<T, ZodTypeDef, unknown>): Promise<T> {
  const text = await c.req.text();
  let raw: unknown = {};
  if (text.trim().length > 0) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw invalid("request body must be valid JSON");
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError("validation_error", "request validation failed", zodDetails(parsed.error));
  return parsed.data;
}

function translate(err: unknown): never {
  if (err instanceof OwnerConfirmationRequired) throw new ApiError("owner_signature_required", err.message, { fields: err.changes });
  if (err instanceof MemoryDiffError) {
    if (err.code === "not_found") throw new ApiError("not_found", err.message);
    if (err.code === "conflict") throw new ApiError("conflict", err.message);
    if (err.code === "unavailable") throw new ApiError("upstream_error", err.message);
    throw new ApiError("validation_error", err.message);
  }
  throw err;
}

const counts = (r: DiffRecord) => ({
  added: r.diff.added.length,
  updated: r.diff.updated.length,
  superseded: r.diff.superseded.length,
  pruned: r.diff.pruned.length,
  proposals: r.diff.profileChanges.filter((c) => isProposalField(c.field)).length,
  rejected: r.result.rejected.length,
});

export const summarizeDiff = (r: DiffRecord) => ({
  id: r.id,
  day: r.day,
  hash: r.hash,
  hcsSeq: r.hcsSeq,
  appliedAt: r.appliedAt,
  confirmedAt: r.confirmedAt,
  createdAt: r.createdAt,
  pendingConfirmation: r.pendingConfirmation,
  counts: counts(r),
});

export interface MemoryRouteDeps {
  memory: MemoryApi;
  userOf: (c: Context) => Promise<string>;
}

export function registerMemoryRoutes(app: Hono, deps: MemoryRouteDeps): void {
  const { memory } = deps;
  const idOf = (c: Context): string => {
    const id = c.req.param("id") ?? "";
    if (!/^\d{1,18}$/.test(id)) throw invalid("invalid diff id (expected a number)");
    return id;
  };

  app.get("/memory/diffs", async (c) => {
    const query = ListQuerySchema.safeParse(c.req.query());
    if (!query.success) throw new ApiError("validation_error", "invalid query", zodDetails(query.error));
    const records = await memory.list(await deps.userOf(c), { limit: query.data.limit, pending: query.data.pending === "1" || query.data.pending === "true" });
    return c.json({ diffs: records.map(summarizeDiff) });
  });

  app.get("/memory/diffs/:id", async (c) => {
    const record = await memory.get(await deps.userOf(c), idOf(c));
    if (!record) throw notFound("memory diff", c.req.param("id"));
    return c.json({ diff: record, counts: counts(record), text: renderDiff(record) });
  });

  app.post("/memory/diffs/:id/confirm", async (c) => {
    const { ownerSig } = await body(c, ConfirmBodySchema);
    const userId = await deps.userOf(c);
    const id = idOf(c);
    try {
      const record = await memory.confirm(userId, id, ownerSig);
      return c.json({ diff: record, counts: counts(record), text: renderDiff(record) });
    } catch (err) {
      return translate(err);
    }
  });

  app.post("/memory/consolidate", async (c) => {
    const options = await body(c, ConsolidateBodySchema);
    try {
      const outcome = await memory.consolidate(await deps.userOf(c), options);
      const { record, rendered, ...rest } = outcome;
      return c.json({ ...rest, ...(record ? { record, counts: counts(record) } : {}), text: rendered ?? "" }, outcome.status === "created" ? 201 : 200);
    } catch (err) {
      return translate(err);
    }
  });
}
