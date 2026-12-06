import { describe, expect, it } from "vitest";
import type { AgentStep } from "../shared/schemas.js";
import { createTestApi, type TestApi } from "./testing.js";

const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

interface Frame {
  event: string;
  data: any;
}

async function frames(res: Response): Promise<Frame[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .map((block) => {
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      return data.length ? { event, data: JSON.parse(data.join("\n")) } : undefined;
    })
    .filter((f): f is Frame => f !== undefined);
}

/** The latest state of every step, in creation order. */
const latest = (fs: Frame[]): AgentStep[] => {
  const byId = new Map<string, AgentStep>();
  for (const f of fs) if (f.event === "step") byId.set(f.data.id, f.data);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
};

async function streamCompose(t: TestApi, body: Record<string, unknown> = {}) {
  const res = await t.app.request("/takes/stream", json({ text: "HBAR will outperform this month", amountUsd: 50, ...body }));
  return { res, frames: await frames(res) };
}

describe("GET /meta", () => {
  it("carries the scheduled-check cost when the runtime can price it, and omits it otherwise", async () => {
    let calls = 0;
    const priced = createTestApi({ overrides: { checkCost: async () => (calls++, { hbarPerCheck: 2.6, reserveHbar: 8, usdPerHbar: 0.05 }) } });
    expect(await (await priced.app.request("/meta")).json()).toMatchObject({ checks: { hbarPerCheck: 2.6, reserveHbar: 8, usdPerHbar: 0.05 } });
    await priced.app.request("/meta");
    expect(calls).toBe(1);
    const failing = createTestApi({ overrides: { checkCost: async () => { throw new Error("rpc down"); } } });
    expect(await (await failing.app.request("/meta")).json()).not.toHaveProperty("checks");
  });
});

describe("streaming agent runs", () => {
  it("POST /takes/stream sends run, every step as it changes, then the outcome; the steps are kept for /activity", async () => {
    const t = createTestApi();
    const { res, frames: fs } = await streamCompose(t);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(fs[0]).toMatchObject({ event: "run", data: { runId: expect.any(String) } });
    const outcome = fs.at(-1)!;
    expect(outcome.event).toBe("outcome");
    expect(outcome.data.kind).toBe("draft");
    const takeId = outcome.data.take.id as string;

    const steps = latest(fs);
    const phases = steps.filter((s) => s.kind === "phase");
    expect(phases.map((s) => [s.phase, s.status])).toEqual([
      ["thesis", "done"],
      ["plan", "done"],
    ]);
    expect(phases[0]?.summary).toContain("long");
    expect(phases[1]?.summary).toMatch(/1 leg/);
    expect(steps.every((s) => s.takeId === takeId)).toBe(true);
    // each phase was sent running first, then done
    expect(fs.filter((f) => f.event === "step" && f.data.id === phases[0]!.id).map((f) => f.data.status)).toEqual(["running", "done"]);

    const activity = (await (await t.app.request(`/takes/${takeId}/activity`)).json()) as { steps: AgentStep[] };
    expect(activity.steps.map((s) => s.id)).toEqual(steps.map((s) => s.id));
    expect(activity.steps.every((s) => s.status === "done")).toBe(true);
  });

  it("validates the body before the stream opens", async () => {
    const t = createTestApi();
    const res = await t.app.request("/takes/stream", json({ text: "x", amountUsd: -1 }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("validation_error");
  });

  it("a failing run ends with an error event carrying the API error and its status", async () => {
    const t = createTestApi({ compileResult: () => ({ ok: false, rejected: { reason: "asset not in catalog" } }) });
    const { frames: fs } = await streamCompose(t);
    const last = fs.at(-1)!;
    expect(last).toMatchObject({ event: "error", data: { error: { code: "thesis_rejected", message: "asset not in catalog", status: 422 } } });
    expect(latest(fs).find((s) => s.phase === "thesis")).toMatchObject({ status: "done", summary: "Rejected: asset not in catalog" });
  });

  it("confirm streams the execution phase; the plain routes record their runs too", async () => {
    const t = createTestApi();
    const composed = (await (await t.app.request("/takes", json({ text: "HBAR will outperform this month", amountUsd: 50 }))).json()) as any;
    const takeId = composed.take.id as string;
    const plainSteps = ((await (await t.app.request(`/takes/${takeId}/activity`)).json()) as { steps: AgentStep[] }).steps;
    expect(plainSteps.filter((s) => s.kind === "phase").map((s) => s.phase)).toEqual(["thesis", "plan"]);

    const res = await t.app.request(`/takes/${takeId}/confirm/stream`, json({}));
    const fs = await frames(res);
    expect(fs[0]).toMatchObject({ event: "run", data: { takeId } });
    expect(fs.at(-1)).toMatchObject({ event: "outcome", data: { kind: "executed" } });
    expect(latest(fs).find((s) => s.phase === "execute" && s.kind === "phase")).toMatchObject({ status: "done", title: "Simulating the basket (dry run)" });

    const unknown = await t.app.request(`/takes/0x${"ab".repeat(32)}/confirm/stream`, json({}));
    expect(unknown.status).toBe(404);
  });
});
