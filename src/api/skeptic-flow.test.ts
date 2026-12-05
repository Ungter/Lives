// Skeptic in the take flow (N6): compose runs the review between plan and confirm; confirm refuses while blocked and asks the owner for
// medium objections. Fakes only: scripted mock LLM, in-memory repo, mock HCS.
import { describe, expect, it } from "vitest";
import { createMemoryFadeStore, createSkeptic } from "../agent/skeptic/index.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { createMockLlm } from "../llm/index.js";
import type { ThesisResult } from "../shared/schemas.js";
import { createTestApi, sampleThesis } from "./testing.js";

const wrongSign = { kind: "wrong_sign_leg", severity: "high", legId: "leg1", detail: "leg1 loses if HBAR rises" };
const sizing = { kind: "sizing", severity: "medium", detail: "too large for the pool" };
const nit = { kind: "other", severity: "low", detail: "wording" };

function setup(objects: unknown[], options: { fade?: boolean; compileResult?: (call: number) => ThesisResult } = {}) {
  const llm = createMockLlm({ objects });
  const hcs = createMockHcsPublisher();
  const fadeStore = createMemoryFadeStore();
  const skeptic = createSkeptic({ llm, hcs, fade: options.fade ?? false, fadeStore, topicId: "0.0.8123" });
  const api = createTestApi({ ...(options.compileResult ? { compileResult: options.compileResult } : {}), overrides: { hcs, skeptic } });
  const json = async (path: string, body?: unknown) => {
    const res = await api.app.request(path, { method: path.endsWith("/skeptic") ? "GET" : "POST", ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const compose = async () => {
    const res = await json("/takes", { text: "HBAR to the moon", amountUsd: 50 });
    expect(res.status).toBe(201);
    return res.body.take as { id: string; skeptic?: any };
  };
  return { llm, hcs, api, json, compose, fadeStore };
}

describe("Skeptic in the take flow", () => {
  it("no objections: the review rides on the compose response and confirm executes", async () => {
    const t = setup([{ objections: [] }]);
    const take = await t.compose();
    expect(take.skeptic).toMatchObject({ status: "clear", revised: false });
    expect(take.skeptic.hash).toMatch(/^sha256:/);
    const confirmed = await t.json(`/takes/${take.id}/confirm`);
    expect(confirmed.body.kind).toBe("executed");
    expect(t.api.executor.executed).toHaveLength(1);
    expect((await t.json(`/takes/${take.id}/skeptic`)).body.skeptic.status).toBe("clear");
  });

  it("high wrong_sign_leg that survives the one revision round blocks: confirm answers 409 and nothing executes", async () => {
    const t = setup([{ objections: [wrongSign] }, { responses: [{ index: 0, stance: "accept", rationale: "yes" }] }, { objections: [wrongSign] }]);
    const take = await t.compose();
    expect(take.skeptic).toMatchObject({ status: "blocked", revised: true });
    expect(t.api.calls).toEqual({ compile: 2, plan: 2 }); // exactly one revision round
    const confirmed = await t.json(`/takes/${take.id}/confirm`, { acknowledgeSkeptic: true });
    expect(confirmed.status).toBe(409);
    expect(confirmed.body.error.message).toMatch(/Skeptic blocked/);
    expect(confirmed.body.error.details.skeptic.status).toBe("blocked");
    expect(t.api.executor.executed).toHaveLength(0);
    expect((await t.api.repo.getTake(take.id))!.status).toBe("draft");
  });

  it("a revision that clears the objection unblocks the take, and the revised proposal is what gets saved", async () => {
    const revised = { ...sampleThesis, horizonDays: 7 };
    const t = setup([{ objections: [wrongSign] }, { responses: [{ index: 0, stance: "revise", rationale: "flip it" }] }, { objections: [] }], {
      compileResult: (call) => ({ ok: true, thesis: call === 1 ? sampleThesis : revised }),
    });
    const take = await t.compose();
    expect(take.skeptic).toMatchObject({ status: "clear", revised: true });
    expect((await t.api.repo.getTake(take.id))!.thesis!.horizonDays).toBe(7);
    // the revision round passed the objection to the compiler as an untrusted note
    expect(t.api.calls).toEqual({ compile: 2, plan: 2 });
    expect((await t.json(`/takes/${take.id}/confirm`)).body.kind).toBe("executed");
  });

  it("medium objections need the owner's explicit acknowledgement", async () => {
    const t = setup([{ objections: [sizing] }, { responses: [{ index: 0, stance: "rebut", rationale: "caps handle it" }] }]);
    const take = await t.compose();
    expect(take.skeptic).toMatchObject({ status: "needs_confirmation" });
    const refused = await t.json(`/takes/${take.id}/confirm`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toMatch(/explicit confirmation/);
    expect(t.api.executor.executed).toHaveLength(0);
    const ok = await t.json(`/takes/${take.id}/confirm`, { acknowledgeSkeptic: true });
    expect(ok.body.kind).toBe("executed");
    expect(ok.body.take.skeptic.confirmedAt).toBeDefined();
  });

  it("low objections are a note: confirm needs nothing extra", async () => {
    const t = setup([{ objections: [nit] }, { responses: [{ index: 0, stance: "rebut", rationale: "fine" }] }]);
    const take = await t.compose();
    expect(take.skeptic.status).toBe("note");
    expect((await t.json(`/takes/${take.id}/confirm`)).body.kind).toBe("executed");
  });

  it("a Skeptic that cannot run asks the owner instead of letting the take through", async () => {
    const t = setup([]); // no scripted answers: the mock throws
    const take = await t.compose();
    expect(take.skeptic).toMatchObject({ status: "needs_confirmation", unavailable: true });
    expect((await t.json(`/takes/${take.id}/confirm`)).status).toBe(409);
  });

  it("records SKEPTIC_REVIEW on the take's topic with the responses", async () => {
    const t = setup([{ objections: [sizing] }, { responses: [{ index: 0, stance: "rebut", rationale: "caps handle it" }] }]);
    const take = await t.compose();
    const sent = t.hcs.published.filter((p) => p.envelope.type === "SKEPTIC_REVIEW");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.envelope.takeId).toBe(take.id);
    expect(sent[0]!.topicId).toBe(t.hcs.topics.get(take.id));
    expect(sent[0]!.envelope.hashes?.review).toBe(take.skeptic.hash);
    expect((sent[0]!.envelope.body as any).rounds[0].responses[0]).toMatchObject({ index: 0, stance: "rebut" });
    expect((await t.api.repo.getTake(take.id))!.hcsTopic).toBe(t.hcs.topics.get(take.id));
  });

  it("SKEPTIC_FADE=1: a high-severity take also opens a paper fade (no transactions); the fade id is on the review view", async () => {
    const t = setup([{ objections: [wrongSign] }, { responses: [{ index: 0, stance: "rebut", rationale: "no" }] }, { objections: [wrongSign] }], { fade: true });
    const take = await t.compose();
    expect(take.skeptic.fadeId).toMatch(/^fade_/);
    const fades = await t.fadeStore.list();
    expect(fades).toHaveLength(1);
    expect(fades[0]).toMatchObject({ takeId: take.id, direction: "short", status: "open" });
    expect(t.api.executor.executed).toHaveLength(0);
    const onTopic = t.hcs.published.filter((p) => p.envelope.type === "SKEPTIC_REVIEW" && p.topicId === "0.0.8123");
    expect(onTopic).toHaveLength(1);
    expect(onTopic[0]!.envelope.body).toMatchObject({ phase: "fade_opened", paper: true });
  });

  it("without a configured Skeptic nothing changes (no review, confirm executes)", async () => {
    const api = createTestApi();
    const res = await api.app.request("/takes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "HBAR to the moon", amountUsd: 50 }) });
    const { take } = (await res.json()) as any;
    expect(take.skeptic).toBeUndefined();
    const confirmed = await api.app.request(`/takes/${take.id}/confirm`, { method: "POST" });
    expect(((await confirmed.json()) as any).kind).toBe("executed");
  });
});
