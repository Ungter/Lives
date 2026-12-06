import { describe, expect, it } from "vitest";
import type { PendingDecision } from "../services/agent.js";
import type { PendingDecisionsApi } from "./pending-routes.js";
import { createTestApi, type TestApi } from "./testing.js";

const post = (): RequestInit => ({ method: "POST" });

function decision(over: Partial<PendingDecision> = {}): PendingDecision {
  return {
    id: "d1",
    action: "trim",
    trimPct: 25,
    decisionNode: "d1",
    rationale: "conviction 0.250 is below the trim threshold 0.4",
    at: "2026-12-05T00:00:00.000Z",
    expiresAt: "2026-12-06T00:00:00.000Z",
    status: "pending",
    reason: "autonomy",
    findingIds: ["f1"],
    ...over,
  };
}

function fakeAgent(): PendingDecisionsApi & { log: string[]; state: PendingDecision[] } {
  const state = [decision(), decision({ id: "d0", decisionNode: "d0", status: "expired" })];
  const log: string[] = [];
  const take = (id?: string) => state.find((d) => d.status === "pending" && (id === undefined || d.id === id));
  return {
    log,
    state,
    listPending: async () => state,
    approveDecision: async (_t, id) => {
      const d = take(id);
      if (!d) return undefined;
      d.status = "approved";
      log.push(`approve:${d.id}`);
      return { decision: d, report: { takeId: "x", status: "open", dryRun: true, steps: [], hcs: [] } as never };
    },
    reject: async (_t, id) => {
      const d = take(id);
      if (!d) return undefined;
      d.status = "rejected";
      log.push(`reject:${d.id}`);
      return d;
    },
  };
}

async function takeIn(t: TestApi): Promise<string> {
  const res = await t.app.request("/takes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "HBAR will outperform this month", amountUsd: 50 }) });
  return ((await res.json()) as { take: { id: string } }).take.id;
}

describe("/takes/:id/pending", () => {
  it("lists pending decisions apart from the resolved history", async () => {
    const agent = fakeAgent();
    const t = createTestApi({ overrides: { agent } });
    const id = await takeIn(t);
    const res = await t.app.request(`/takes/${id}/pending`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pending: PendingDecision[]; history: PendingDecision[] };
    expect(body.pending.map((d) => d.id)).toEqual(["d1"]);
    expect(body.history.map((d) => d.status)).toEqual(["expired"]);
  });

  it("an approved decision the policy stopped shows its clear status in the history and in the approve response", async () => {
    const agent = fakeAgent();
    agent.state.push(decision({ id: "d2", decisionNode: "d2", status: "blocked_by_policy" }));
    agent.approveDecision = async () => ({ decision: decision({ status: "blocked_by_policy" }), note: "needs_approval(postCore): approval_required" });
    const t = createTestApi({ overrides: { agent } });
    const id = await takeIn(t);
    const body = (await (await t.app.request(`/takes/${id}/pending`)).json()) as { history: PendingDecision[] };
    expect(body.history.map((d) => d.status)).toContain("blocked_by_policy");
    const res = (await (await t.app.request(`/takes/${id}/pending/d1/approve`, post())).json()) as { decision: PendingDecision; note: string };
    expect(res.decision.status).toBe("blocked_by_policy");
    expect(res.note).toMatch(/needs_approval/);
  });

  it("approve runs once; the second approve and an unknown id are 404", async () => {
    const agent = fakeAgent();
    const t = createTestApi({ overrides: { agent } });
    const id = await takeIn(t);
    const ok = await t.app.request(`/takes/${id}/pending/d1/approve`, post());
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { decision: PendingDecision }).decision.status).toBe("approved");
    expect((await t.app.request(`/takes/${id}/pending/d1/approve`, post())).status).toBe(404);
    expect((await t.app.request(`/takes/${id}/pending/nope/approve`, post())).status).toBe(404);
    expect(agent.log).toEqual(["approve:d1"]);
  });

  it("reject closes the decision; malformed ids are 400; unknown takes are 404", async () => {
    const agent = fakeAgent();
    const t = createTestApi({ overrides: { agent } });
    const id = await takeIn(t);
    const res = await t.app.request(`/takes/${id}/pending/d1/reject`, post());
    expect(res.status).toBe(200);
    expect(agent.log).toEqual(["reject:d1"]);
    expect((await t.app.request(`/takes/${id}/pending/bad%20id/reject`, post())).status).toBe(400);
    expect((await t.app.request(`/takes/0x${"ab".repeat(32)}/pending`)).status).toBe(404);
  });

  it("without an agent there is nothing pending", async () => {
    const t = createTestApi();
    const id = await takeIn(t);
    const body = (await (await t.app.request(`/takes/${id}/pending`)).json()) as { pending: unknown[] };
    expect(body.pending).toEqual([]);
    expect((await t.app.request(`/takes/${id}/pending/d1/approve`, post())).status).toBe(404);
  });
});
