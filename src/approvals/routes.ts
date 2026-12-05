// Approval inbox endpoints (N7, backend only):
//   GET  /approvals?status=&takeId=&limit=   -> { approvals: ApprovalView[] }      scheduled-transaction approvals of the user's takes
//   GET  /approvals/:id                      -> { approval: ApprovalView }         decoded inner transaction, amounts, policy reasons (re-reads the mirror node)
//   POST /approvals/:id/bytes  { preview? }  -> SignBytes                          frozen ScheduleSign bytes (base64) for the owner to sign in HashPack (RETURN_BYTES)
//   POST /approvals/:id/reject { dryRun? }   -> { approval, submitted, dryRun, delete? }  ScheduleDelete; dry-run unless LIVE_TX=1
//   POST /approvals/sync                     -> SyncSummary                        refresh pending approvals and resume resolved sagas
import type { Context, Hono } from "hono";
import { z, type ZodType, type ZodTypeDef } from "zod";
import { ApiError, conflict, invalid, notFound, zodDetails } from "../api/errors.js";
import { ApprovalNotFoundError, ApprovalStateError, type ApprovalService } from "./service.js";
import { ApprovalStatusSchema, ApprovalUnavailableError } from "./types.js";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const BytesBody = z.object({ preview: z.boolean().optional() }).strict();
const RejectBody = z.object({ dryRun: z.boolean().optional() }).strict();
const ListQuery = z.object({
  status: ApprovalStatusSchema.optional(),
  takeId: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export interface ApprovalRouteDeps {
  approvals: ApprovalService;
  /** True when the caller may see the approvals of this take (the take belongs to the user). */
  authorize(c: Context, takeId: string): Promise<boolean>;
}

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

function mapError(err: unknown): never {
  if (err instanceof ApprovalNotFoundError) throw notFound("approval");
  if (err instanceof ApprovalStateError || err instanceof ApprovalUnavailableError) throw conflict(err.message);
  throw err;
}

export function registerApprovalRoutes(app: Hono, deps: ApprovalRouteDeps): void {
  const { approvals } = deps;

  const idOf = (c: Context): string => {
    const id = c.req.param("id") ?? "";
    if (!ID.test(id)) throw invalid("invalid approval id");
    return id;
  };

  /** Loads the approval (404 for one the caller may not see: ids do not leak across users). */
  async function visible(c: Context, id: string) {
    const record = await approvals.get(id);
    if (!record || !(await deps.authorize(c, record.takeId))) throw notFound("approval", id);
    return record;
  }

  app.get("/approvals", async (c) => {
    const parsed = ListQuery.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
    if (!parsed.success) throw new ApiError("validation_error", "invalid query", zodDetails(parsed.error));
    if (parsed.data.takeId && !(await deps.authorize(c, parsed.data.takeId))) return c.json({ approvals: [] });
    const rows = await approvals.list(parsed.data);
    const out = [];
    const allowed = new Map<string, boolean>();
    for (const r of rows) {
      if (!allowed.has(r.takeId)) allowed.set(r.takeId, await deps.authorize(c, r.takeId));
      if (allowed.get(r.takeId)) out.push(approvals.view(r));
    }
    return c.json({ approvals: out });
  });

  app.post("/approvals/sync", async (c) => c.json(await approvals.sync()));

  app.get("/approvals/:id", async (c) => {
    const id = idOf(c);
    await visible(c, id);
    try {
      return c.json({ approval: approvals.view(await approvals.refresh(id)) });
    } catch (err) {
      return mapError(err);
    }
  });

  app.post("/approvals/:id/bytes", async (c) => {
    const id = idOf(c);
    await visible(c, id);
    const opts = await body(c, BytesBody);
    try {
      return c.json(await approvals.bytes(id, opts));
    } catch (err) {
      return mapError(err);
    }
  });

  app.post("/approvals/:id/reject", async (c) => {
    const id = idOf(c);
    await visible(c, id);
    const opts = await body(c, RejectBody);
    try {
      const out = await approvals.reject(id, opts);
      return c.json({ approval: approvals.view(out.record), submitted: out.submitted, dryRun: out.dryRun, ...(out.delete ? { delete: out.delete } : {}) });
    } catch (err) {
      return mapError(err);
    }
  });
}
