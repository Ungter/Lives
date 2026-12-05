// Parked conviction decisions (S6): list, approve, reject. A trim or exit that needs the owner's approval (autonomy level / threshold,
// or a policy needs_approval) waits here until approved, rejected or expired. Approving runs it exactly once.
import type { Context, Hono } from "hono";
import type { ExecutionReport } from "../shared/schemas.js";
import type { PendingDecision } from "../services/agent.js";
import { ApiError } from "./errors.js";

export interface PendingDecisionsApi {
  listPending(takeId: string): Promise<PendingDecision[]>;
  approveDecision(takeId: string, decisionId?: string): Promise<{ decision: PendingDecision; report?: ExecutionReport; note?: string } | undefined>;
  reject(takeId: string, decisionId?: string): Promise<PendingDecision | undefined>;
}

export interface PendingRouteDeps {
  agent: PendingDecisionsApi;
  /** Resolves the take for the caller (404 / ownership checks) and returns its id. */
  takeIdOf(c: Context): Promise<string>;
}

const DECISION_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

function decisionParam(c: Context): string {
  const id = c.req.param("decisionId") ?? "";
  if (!DECISION_ID.test(id)) throw new ApiError("validation_error", "invalid decision id");
  return id;
}

export function registerPendingRoutes(app: Hono, deps: PendingRouteDeps): void {
  app.get("/takes/:id/pending", async (c) => {
    const takeId = await deps.takeIdOf(c);
    const decisions = await deps.agent.listPending(takeId);
    return c.json({ takeId, pending: decisions.filter((d) => d.status === "pending"), history: decisions.filter((d) => d.status !== "pending") });
  });

  app.post("/takes/:id/pending/:decisionId/approve", async (c) => {
    const takeId = await deps.takeIdOf(c);
    const out = await deps.agent.approveDecision(takeId, decisionParam(c));
    if (!out) throw new ApiError("not_found", "no such pending decision (it may have been resolved or expired)");
    return c.json({ takeId, decision: { ...out.decision, status: "approved" }, report: out.report, ...(out.note ? { note: out.note } : {}) });
  });

  app.post("/takes/:id/pending/:decisionId/reject", async (c) => {
    const takeId = await deps.takeIdOf(c);
    const out = await deps.agent.reject(takeId, decisionParam(c));
    if (!out) throw new ApiError("not_found", "no such pending decision (it may have been resolved or expired)");
    return c.json({ takeId, decision: out });
  });
}
