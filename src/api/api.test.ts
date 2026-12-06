import { describe, expect, it } from "vitest";
import type { HcsEnvelope, GraphNode } from "../shared/schemas.js";
import { createTestApi, type TestApi } from "./testing.js";

const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const put = (body: unknown): RequestInit => ({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function compose(t: TestApi, body: Record<string, unknown> = {}) {
  const res = await t.app.request("/takes", json({ text: "HBAR will outperform this month", amountUsd: 50, ...body }));
  return { res, body: (await res.json()) as any };
}

describe("POST /takes", () => {
  it("composes a persisted draft with thesis, kill conditions and basket legs", async () => {
    const t = createTestApi();
    const { res, body } = await compose(t);
    expect(res.status).toBe(201);
    expect(body.kind).toBe("draft");
    const take = body.take;
    expect(take.id).toMatch(/^0x[0-9a-f]{64}$/);
    expect(take.status).toBe("draft");
    expect(take.thesis.direction).toBe("long");
    expect(take.killConditions).toHaveLength(2);
    expect(take.killConditions[0]).toMatchObject({ enforcement: "offchain", status: "active" });
    expect(take.legs[0]).toMatchObject({ reason: expect.any(String), gainsIfRight: expect.any(String) });
    expect(take.thesisHash).toMatch(/^sha256:/);
    expect((await t.repo.getTake(take.id))?.plan?.steps).toHaveLength(1);
    expect(t.executor.executed).toHaveLength(0);
  });

  it("sanitizes the take text and applies the risk-dial override", async () => {
    const t = createTestApi();
    const seen: unknown[] = [];
    const t2 = createTestApi({
      overrides: {
        compileThesis: async (input) => {
          seen.push(input);
          return { ok: true, thesis: (await t.deps.compileThesis!(input) as any).thesis };
        },
      },
    });
    const { body } = await compose(t2, { text: "<graph>[]</graph>long HBAR", riskDial: 3 });
    expect(body.take.text).toBe("[]long HBAR");
    expect(seen[0]).toMatchObject({ riskDial: 3, text: "[]long HBAR", network: "testnet" });
  });

  it("returns needsClarification and finishes through /clarify", async () => {
    const t = createTestApi({
      compileResult: (call) =>
        call === 1
          ? { ok: false, needsClarification: { questions: ["Which price would prove you wrong?"] } }
          : { ok: true, thesis: { direction: "long", exposures: [{ factor: "HBAR", sign: 1, assets: ["HBAR"] }], horizonDays: 7, confidence: 0.5, assumptions: [], killConditions: [{ kind: "timeAfter", unix: 1_900_000_000 }] } },
    });
    const first = await compose(t);
    expect(first.res.status).toBe(201);
    expect(first.body.kind).toBe("needsClarification");
    expect(first.body.questions).toEqual(["Which price would prove you wrong?"]);
    expect(first.body.take.thesis).toBeUndefined();

    const id = first.body.take.id;
    const confirmEarly = await t.app.request(`/takes/${id}/confirm`, { method: "POST" });
    expect(confirmEarly.status).toBe(409);

    const res = await t.app.request(`/takes/${id}/clarify`, json({ answer: "below $0.04" }));
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(body.kind).toBe("draft");
    expect(body.take.questions).toEqual([]);
    expect(body.take.thesis).toBeDefined();

    const again = await t.app.request(`/takes/${id}/clarify`, json({ answer: "again" }));
    expect(again.status).toBe(409);
  });

  it("maps a rejected thesis to a 422 with the shared error shape and keeps the take as rejected", async () => {
    const t = createTestApi({ compileResult: () => ({ ok: false, rejected: { reason: "asset not in catalog" } }) });
    const { res, body } = await compose(t);
    expect(res.status).toBe(422);
    expect(body).toEqual({ error: { code: "thesis_rejected", message: "asset not in catalog", details: { takeId: expect.any(String) } } });
    const stored = await t.repo.getTake(body.error.details.takeId);
    expect(stored?.status).toBe("rejected");
  });

  it("returns upstream_error when a collaborator throws", async () => {
    const t = createTestApi({ overrides: { planBasket: async () => { throw new Error("quoter down"); } } });
    const { res, body } = await compose(t);
    expect(res.status).toBe(502);
    expect(body.error.code).toBe("upstream_error");
    expect(body.error.message).toContain("quoter down");
  });

  it.each([
    ["missing amount", { text: "long HBAR" }],
    ["negative amount", { text: "long HBAR", amountUsd: -5 }],
    ["amount as string", { text: "long HBAR", amountUsd: "50" }],
    ["short text", { text: "x", amountUsd: 5 }],
    ["risk dial out of range", { text: "long HBAR", amountUsd: 5, riskDial: 4 }],
    ["bad condition", { text: "long HBAR", amountUsd: 5, condition: { pair: "hbar", op: "=", level: 1 } }],
  ])("rejects %s with validation_error", async (_name, payload) => {
    const t = createTestApi();
    const res = await t.app.request("/takes", json(payload));
    const body = (await res.json()) as any;
    expect(res.status).toBe(400);
    expect(body.error.code).toBe("validation_error");
    expect(Array.isArray(body.error.details)).toBe(true);
    expect(t.calls.compile).toBe(0);
  });

  it("rejects invalid JSON and an empty body", async () => {
    const t = createTestApi();
    const bad = await t.app.request("/takes", { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error.message).toMatch(/valid JSON/);
    const empty = await t.app.request("/takes", { method: "POST" });
    expect(empty.status).toBe(400);
  });
});

describe("confirm / approve / exit", () => {
  it("executes through the executor when the amount is within the autonomy threshold", async () => {
    const t = createTestApi({ profile: { autonomyThresholdUsd: 100 } });
    const { body } = await compose(t, { amountUsd: 100 });
    const id = body.take.id;
    const res = await t.app.request(`/takes/${id}/confirm`, { method: "POST" });
    const out = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(out.kind).toBe("executed");
    expect(out.take.status).toBe("open");
    expect(out.report.status).toBe("open");
    expect(t.executor.executed).toEqual([{ takeId: id, dryRun: true }]);
    expect(t.events.history.get(id)?.some((e) => e.kind === "take_status" && e.status === "open")).toBe(true);
    // THESIS audit message published on the take topic
    const published = (t.deps.hcs as any).published as { envelope: HcsEnvelope }[];
    expect(published.map((p) => p.envelope.type)).toEqual(["THESIS"]);
    expect(published[0]!.envelope.hashes?.thesis).toBe(body.take.thesisHash);
    expect(out.take.hcsTopic).toBeDefined();
    // a second confirm is a conflict, never a second trade
    const twice = await t.app.request(`/takes/${id}/confirm`, { method: "POST" });
    expect(twice.status).toBe(409);
    expect(t.executor.executed).toHaveLength(1);
  });

  it("parks an over-threshold take as awaiting_approval and executes only after approve", async () => {
    const t = createTestApi({ profile: { autonomyThresholdUsd: 100 } });
    const { body } = await compose(t, { amountUsd: 100.01 });
    const id = body.take.id;
    const res = await t.app.request(`/takes/${id}/confirm`, { method: "POST" });
    const out = (await res.json()) as any;
    expect(out.kind).toBe("awaiting_approval");
    expect(out.take.displayStatus).toBe("awaiting_approval");
    expect(out.take.status).toBe("draft");
    expect(t.executor.executed).toHaveLength(0);

    const list = (await (await t.app.request("/takes")).json()) as any;
    expect(list.takes[0]).toMatchObject({ id, displayStatus: "awaiting_approval" });

    const repeat = (await (await t.app.request(`/takes/${id}/confirm`, { method: "POST" })).json()) as any;
    expect(repeat.kind).toBe("awaiting_approval");
    expect(t.executor.executed).toHaveLength(0);

    const approved = (await (await t.app.request(`/takes/${id}/approve`, { method: "POST" })).json()) as any;
    expect(approved.kind).toBe("executed");
    expect(approved.take.approval).toBe("approved");
    expect(t.executor.executed).toHaveLength(1);
    expect((await t.app.request(`/takes/${id}/approve`, { method: "POST" })).status).toBe(409);
  });

  it("honours the user's autonomy level (ask always needs approval, auto never does)", async () => {
    const ask = createTestApi();
    ask.repo.autonomy.set("default", "ask");
    const a = await compose(ask, { amountUsd: 1 });
    const askOut = (await (await ask.app.request(`/takes/${a.body.take.id}/confirm`, { method: "POST" })).json()) as any;
    expect(askOut.kind).toBe("awaiting_approval");

    const auto = createTestApi({ profile: { autonomyThresholdUsd: 1 } });
    auto.repo.autonomy.set("default", "auto");
    const b = await compose(auto, { amountUsd: 900 });
    const autoOut = (await (await auto.app.request(`/takes/${b.body.take.id}/confirm`, { method: "POST" })).json()) as any;
    expect(autoOut.kind).toBe("executed");
  });

  it("arms a conditional take instead of executing and cancels it on exit", async () => {
    const t = createTestApi();
    const { body } = await compose(t, { condition: { pair: "HBAR/USD", op: "<", level: 0.05 } });
    expect(body.take.condition).toEqual({ pair: "HBAR/USD", op: "<", level: 0.05 });
    const out = (await (await t.app.request(`/takes/${body.take.id}/confirm`, { method: "POST" })).json()) as any;
    expect(out.kind).toBe("armed");
    expect(out.take.status).toBe("armed");
    expect(t.executor.executed).toHaveLength(0);
    const exit = (await (await t.app.request(`/takes/${body.take.id}/exit`, { method: "POST" })).json()) as any;
    expect(exit.take.status).toBe("closed");
    expect(t.executor.exited).toHaveLength(0);
  });

  it("returns upstream_error and keeps the take a draft when execution throws", async () => {
    const t = createTestApi();
    t.executor.executePlan = async () => {
      throw new Error("simulation reverted");
    };
    const { body } = await compose(t);
    const res = await t.app.request(`/takes/${body.take.id}/confirm`, { method: "POST" });
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error.message).toContain("simulation reverted");
    expect((await t.repo.getTake(body.take.id))?.status).toBe("draft");
  });

  it("exits an open take through the executor as the owner", async () => {
    const t = createTestApi();
    const { body } = await compose(t);
    const id = body.take.id;
    await t.app.request(`/takes/${id}/confirm`, { method: "POST" });
    const res = await t.app.request(`/takes/${id}/exit`, json({ reason: "changed my mind" }));
    const out = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(out.kind).toBe("exited");
    expect(out.take.status).toBe("closed");
    expect(t.executor.exited).toEqual([{ takeId: id, reason: "changed my mind", source: "owner" }]);
    expect((await t.app.request(`/takes/${id}/exit`, { method: "POST" })).status).toBe(409);
  });

  it("declines a draft on exit", async () => {
    const t = createTestApi();
    const { body } = await compose(t);
    const out = (await (await t.app.request(`/takes/${body.take.id}/exit`, { method: "POST" })).json()) as any;
    expect(out.take.status).toBe("rejected");
  });
});

describe("reads", () => {
  it("lists takes and filters by status", async () => {
    const t = createTestApi();
    await compose(t);
    const second = await compose(t, { text: "SAUCE to the moon" });
    await t.app.request(`/takes/${second.body.take.id}/confirm`, { method: "POST" });
    const all = (await (await t.app.request("/takes")).json()) as any;
    expect(all.takes).toHaveLength(2);
    expect(all.takes[0]).toMatchObject({ direction: "long", legCount: 1 });
    const open = (await (await t.app.request("/takes?status=open")).json()) as any;
    expect(open.takes.map((x: any) => x.id)).toEqual([second.body.take.id]);
    expect((await t.app.request("/takes?status=bogus")).status).toBe(400);
  });

  it("GET /takes/:id returns executions with HashScan links and P&L; 404 and 400 for bad ids", async () => {
    const t = createTestApi();
    const { body } = await compose(t);
    const id = body.take.id;
    await t.app.request(`/takes/${id}/confirm`, { method: "POST" });
    t.repo.addExecution(id, { stepId: "s1", kind: "evm", status: "settled", txId: "0.0.12345@1700000000.123456789", dryRun: false, createdAt: "2026-01-01T00:00:00.000Z" });
    t.repo.addExecution(id, { stepId: "s2", kind: "evm", status: "simulated", txId: "0.0.1@1.1", dryRun: true, createdAt: "2026-01-01T00:00:00.000Z" });
    const out = (await (await t.app.request(`/takes/${id}`)).json()) as any;
    expect(out.take.pnlUsd).toBe(1.5);
    expect(out.take.executions[0].hashscanUrl).toBe("https://hashscan.io/testnet/transaction/0.0.12345@1700000000.123456789");
    expect(out.take.executions[1].hashscanUrl).toBeUndefined();

    const missing = await t.app.request(`/takes/0x${"ab".repeat(32)}`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as any).error.code).toBe("not_found");
    expect((await t.app.request("/takes/not-an-id")).status).toBe(400);
  });

  it("GET /takes/:id/graph returns visible nodes, edges, conviction and thresholds", async () => {
    const t = createTestApi({ profile: { tauTrim: 0.45, tauExit: 0.15 } });
    const { body } = await compose(t);
    const id = body.take.id;
    const node = (nodeId: string, type: GraphNode["type"], extra: Partial<GraphNode> = {}): GraphNode => ({
      id: nodeId, takeId: id, type, content: nodeId, status: "active", visible: true, parents: [], meta: {}, ...extra,
    });
    t.repo.setGraph(
      id,
      [
        node("goal", "goal"),
        node("h1", "hypothesis", { parents: ["goal"], status: "disproved" }),
        node("f1", "finding", { meta: { bearsOn: ["h1"], polarity: -1, strength: 0.8 } }),
        node("d1", "decision", { parents: ["f1"] }),
        node("old", "finding", { visible: false, parents: ["goal"] }),
      ],
      [],
      0.31,
    );
    const out = (await (await t.app.request(`/takes/${id}/graph`)).json()) as any;
    expect(out.nodes.map((n: any) => n.id)).toEqual(["goal", "h1", "f1", "d1"]);
    expect(out.edges).toEqual(
      expect.arrayContaining([
        { from: "goal", to: "h1" },
        { from: "f1", to: "h1", relation: "bears_on" },
        { from: "f1", to: "d1" },
      ]),
    );
    expect(out.edges.some((e: any) => e.from === "goal" && e.to === "old")).toBe(false);
    expect(out.conviction).toBe(0.31);
    expect(out.thresholds).toEqual({ tauTrim: 0.45, tauExit: 0.15 });
  });

  it("GET /takes/:id/hcs merges local (dry-run) messages with the mirror timeline", async () => {
    const entry = (seq: number): any => ({
      topicId: "0.0.777", seq, consensusTimestamp: `170000000${seq}.000000001`, text: "{}",
      envelope: { v: 1, type: "EXIT", takeId: "x", ts: "2026-01-01T00:00:00.000Z", body: { reason: "stop" }, hashes: {} },
    });
    const t = createTestApi({ overrides: { readTimeline: async () => [entry(1), entry(2)] } });
    const { body } = await compose(t);
    const id = body.take.id;
    await t.repo.setHcsTopic(id, "0.0.777");
    t.repo.setLocalHcs(id, [
      { topic: "0.0.777", seq: 9_000_001, type: "THESIS", hash: "sha256:" + "0".repeat(64), dryRun: true, createdAt: "2026-01-01T00:00:00.000Z" },
      { topic: "0.0.777", seq: 1, type: "EXIT", hash: "sha256:" + "1".repeat(64), dryRun: false, createdAt: "2026-01-01T00:00:01.000Z" },
    ]);
    const out = (await (await t.app.request(`/takes/${id}/hcs`)).json()) as any;
    expect(out.topicId).toBe("0.0.777");
    expect(out.topicUrl).toBe("https://hashscan.io/testnet/topic/0.0.777");
    expect(out.entries.map((e: any) => [e.seq, e.type, e.dryRun, e.source])).toEqual([
      [1, "EXIT", false, "mirror"],
      [2, "EXIT", false, "mirror"],
      [9_000_001, "THESIS", true, "local"],
    ]);
  });

  it("GET /takes/:id/hcs skips the mirror for dry-run-only topics and tolerates mirror failures", async () => {
    let reads = 0;
    const t = createTestApi({ overrides: { readTimeline: async () => { reads += 1; throw new Error("mirror 503"); } } });
    const { body } = await compose(t);
    const id = body.take.id;
    await t.repo.setHcsTopic(id, "0.0.9123456789");
    t.repo.setLocalHcs(id, [{ topic: "0.0.9123456789", seq: 9_000_001, type: "THESIS", hash: "sha256:" + "0".repeat(64), dryRun: true, createdAt: "2026-01-01T00:00:00.000Z" }]);
    let out = (await (await t.app.request(`/takes/${id}/hcs`)).json()) as any;
    expect(reads).toBe(0);
    expect(out.entries).toHaveLength(1);
    expect(out.topicUrl).toBeUndefined();

    t.repo.setLocalHcs(id, []);
    out = (await (await t.app.request(`/takes/${id}/hcs`)).json()) as any;
    expect(reads).toBe(1);
    expect(out.mirrorError).toBe("mirror 503");
    expect(out.entries).toEqual([]);
  });

  it("GET /takes/:id/hcs has no topic before confirmation", async () => {
    const t = createTestApi();
    const { body } = await compose(t);
    const out = (await (await t.app.request(`/takes/${body.take.id}/hcs`)).json()) as any;
    expect(out).toMatchObject({ topicId: null, entries: [] });
  });
});

describe("profile and misc", () => {
  it("GET /profile and PUT /profile (validation, versioning, owner signature)", async () => {
    const t = createTestApi();
    const got = (await (await t.app.request("/profile")).json()) as any;
    expect(got.profile).toMatchObject({ userId: "default", riskDial: 1, tauTrim: 0.4 });

    const saved = await t.app.request("/profile", put({ riskDial: 2, tauTrim: 0.5, tauExit: 0.25, autonomyThresholdUsd: 20, bannedAssets: ["SAUCE"] }));
    const out = (await saved.json()) as any;
    expect(saved.status).toBe(200);
    expect(out.profile).toMatchObject({ userId: "default", riskDial: 2, autonomyThresholdUsd: 20, bannedAssets: ["SAUCE"], version: 2 });

    const bad = await t.app.request("/profile", put({ tauTrim: 0.2, tauExit: 0.3 }));
    expect(bad.status).toBe(400);
    const unknown = await t.app.request("/profile", put({ userId: "someone-else" }));
    expect(unknown.status).toBe(400);
    const range = await t.app.request("/profile", put({ riskDial: 9 }));
    expect(range.status).toBe(400);

    const guarded = createTestApi({ overrides: { saveProfile: async () => { throw new Error("hard-rule change needs an ownerSig"); } } });
    const denied = await guarded.app.request("/profile", put({ riskDial: 3 }));
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as any).error.code).toBe("owner_signature_required");
  });

  it("serves /health and /meta, answers unknown routes in the error shape, and sets CORS", async () => {
    const t = createTestApi({ overrides: { webOrigins: ["http://localhost:3000"] } });
    expect(await (await t.app.request("/health")).json()).toEqual({ ok: true });
    expect(await (await t.app.request("/meta")).json()).toEqual({ network: "testnet", liveTx: false, dryRun: true });
    const nf = await t.app.request("/nope");
    expect(nf.status).toBe(404);
    expect(((await nf.json()) as any).error.code).toBe("not_found");
    const res = await t.app.request("/takes", { headers: { origin: "http://localhost:3000" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    const pre = await t.app.request("/takes", { method: "OPTIONS", headers: { origin: "http://localhost:3000", "access-control-request-method": "PUT" } });
    expect(pre.headers.get("access-control-allow-methods")).toContain("PUT");
  });

  it("with an owner key, reads stay public and every write needs Authorization: Bearer <key>", async () => {
    const key = "owner-key-0123456789";
    const t = createTestApi({ overrides: { accessToken: key, webOrigins: ["https://hunch.example"] } });
    expect((await t.app.request("/takes")).status).toBe(200);
    expect((await t.app.request("/profile")).status).toBe(200);
    const anonymous = await t.app.request("/profile", { ...put({ riskDial: 2 }), headers: { "content-type": "application/json", origin: "https://hunch.example" } });
    expect(anonymous.status).toBe(401);
    expect(((await anonymous.json()) as any).error).toMatchObject({ code: "unauthorized", message: expect.stringMatching(/owner key/) });
    expect(anonymous.headers.get("access-control-allow-origin")).toBe("https://hunch.example");
    const wrong = await t.app.request("/profile", { ...put({ riskDial: 2 }), headers: { "content-type": "application/json", authorization: "Bearer nope" } });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as any).error.message).toBe("wrong owner key");
    expect((await t.app.request("/takes", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBe(401);
    const owner = await t.app.request("/profile", { ...put({ riskDial: 2 }), headers: { "content-type": "application/json", authorization: `Bearer ${key}` } });
    expect(owner.status).toBe(200);
    const pre = await t.app.request("/profile", { method: "OPTIONS", headers: { origin: "https://hunch.example", "access-control-request-method": "PUT", "access-control-request-headers": "authorization" } });
    expect(pre.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
    // without a key the API stays open (local single-user mode)
    expect((await createTestApi().app.request("/profile", put({ riskDial: 2 }))).status).toBe(200);
  });

  it("resolveUser seam isolates takes per user", async () => {
    const t = createTestApi({ overrides: { resolveUser: (c) => c.req.header("x-user") ?? "alice" } });
    const { body } = await compose(t);
    const id = body.take.id;
    expect((await t.app.request(`/takes/${id}`)).status).toBe(200);
    expect((await t.app.request(`/takes/${id}`, { headers: { "x-user": "mallory" } })).status).toBe(404);
    expect(((await (await t.app.request("/takes", { headers: { "x-user": "mallory" } })).json()) as any).takes).toEqual([]);
  });
});
