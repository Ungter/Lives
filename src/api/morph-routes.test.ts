import { describe, expect, it } from "vitest";
import { createMorphService } from "../morphs/service.js";
import { createMemoryMorphStore } from "../morphs/store.js";
import type { PriceSource } from "../shared/ports.js";
import { defaultProfile, type ExecutionReport } from "../shared/schemas.js";
import { createMemoryTakeRepo } from "./repo.memory.js";
import { createFakeExecutor, createFakeGraphEvents, createTestApi } from "./testing.js";

const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function rig(options: { trim?: boolean; morphs?: boolean } = {}) {
  const repo = createMemoryTakeRepo();
  const events = createFakeGraphEvents();
  const trims: { takeId: string; pct: number; reason: string; requestId: string }[] = [];
  const executor = Object.assign(createFakeExecutor(), options.trim === false ? {} : {
    async trimTake(takeId: string, pct: number, reason: string, requestId: string): Promise<ExecutionReport> {
      trims.push({ takeId, pct, reason, requestId });
      return { takeId, status: "partial", steps: [], dryRun: true, hcs: [] };
    },
  });
  const price = { HBAR: 0.05 };
  const prices: PriceSource = {
    latest: async (pair) => {
      const asset = pair.split("/")[0] as keyof typeof price;
      if (!(asset in price)) throw new Error(`no feed for ${pair}`);
      return { pair, price: price[asset], confidence: 0, publishTime: 1, source: "mock" };
    },
    subscribe: () => () => undefined,
  };
  const store = createMemoryMorphStore();
  const profile = defaultProfile();
  const morphs = createMorphService({ repo, store, prices, executor, events, getProfile: async () => profile, liveTx: false });
  const t = createTestApi({ overrides: { repo, executor, events, ...(options.morphs === false ? {} : { morphs }) } });
  return { ...t, repo, store, trims, price, executor, events };
}

async function draft(t: ReturnType<typeof rig>) {
  const res = await t.app.request("/takes", json({ text: "HBAR will outperform this month", amountUsd: 50 }));
  return ((await res.json()) as any).take.id as string;
}

async function morphOf(t: ReturnType<typeof rig>, id: string) {
  const res = await t.app.request(`/takes/${id}/morph`);
  expect(res.status).toBe(200);
  return ((await res.json()) as any).morph;
}

describe("GET /takes/:id/morph", () => {
  it("is built during compose and served with resolved bindings and live data", async () => {
    const t = rig();
    const id = await draft(t);
    expect(t.store.morphs.get(id)).toMatchObject({ generator: "template", revision: 1 });
    const morph = await morphOf(t, id);
    expect(morph).toMatchObject({ v: 1, takeId: id, resolved: true });
    expect(JSON.stringify([morph.card, morph.blocks])).not.toContain("{{");
    expect(morph.live).toMatchObject({ status: "draft", dryRun: true, legCount: 1, activeRules: 2, checkIntervalSec: 3_600 });
    expect(morph.live.legs[0]).toMatchObject({ asset: "HBAR", priceUsd: 0.05, baselineUsd: 0.05, changePct: 0 });
    expect(morph.live.actions).toMatchObject({ trim: { enabled: false }, exit: { enabled: true } });
    expect(morph.live.rules.map((r: any) => r.text)).toEqual(["HBAR/USD falls below 0.04", "conviction drops below 20%"]);
  });

  it("tracks prices against the baseline once the take is open", async () => {
    const t = rig();
    const id = await draft(t);
    await t.app.request(`/takes/${id}/confirm`, { method: "POST" });
    t.price.HBAR = 0.06;
    const morph = await morphOf(t, id);
    expect(morph.live.status).toBe("open");
    expect(morph.live.legs[0].changePct).toBeCloseTo(0.2);
    expect(morph.live.legs[0].pnlUsd).toBeCloseTo(10);
    expect(morph.live.pnlSource).toBe("executor"); // the fake executor reports pnlUsd 1.5
    expect(morph.live.pnlUsd).toBe(1.5);
    expect(morph.live.actions.trim).toEqual({ enabled: true });
  });

  it("answers null without a morph service, 404 for someone else's take, 400 for a bad id", async () => {
    const t = rig({ morphs: false });
    const id = await draft(t);
    expect(await morphOf(t, id)).toBeNull();
    const other = rig();
    const otherId = await draft(other);
    const stranger = createTestApi({ overrides: { repo: other.repo, morphs: (other.deps as any).morphs, resolveUser: () => "mallory" } });
    expect((await stranger.app.request(`/takes/${otherId}/morph`)).status).toBe(404);
    expect((await other.app.request(`/takes/nope/morph`)).status).toBe(400);
  });

  it("builds a template morph on read for a take that has a basket but no morph", async () => {
    const t = rig();
    const id = await draft(t);
    t.store.morphs.clear();
    const morph = await morphOf(t, id);
    expect(morph.generator).toBe("template");
    expect(t.store.morphs.has(id)).toBe(true);
  });
});

describe("POST /takes/:id/morph/actions/:actionId", () => {
  async function open(t: ReturnType<typeof rig>) {
    const id = await draft(t);
    await t.app.request(`/takes/${id}/confirm`, { method: "POST" });
    return id;
  }

  it("trims through the executor within the slider bounds (dry run) and returns the updated morph", async () => {
    const t = rig();
    const id = await open(t);
    const res = await t.app.request(`/takes/${id}/morph/actions/trim`, json({ value: 30, requestId: "req-000001" }));
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(body.result).toMatchObject({ actionId: "trim", kind: "trim", dryRun: true, status: "partial" });
    expect(t.trims).toEqual([{ takeId: id, pct: 30, reason: "owner trimmed 30% from the morph", requestId: "req-000001" }]);
    expect(body.morph.live.status).toBe("partial");
    expect(t.events.history.get(id)?.some((e) => e.kind === "take_status" && e.status === "partial")).toBe(true);
    expect((await t.app.request(`/takes/${id}/morph/actions/trim`, json({ value: 101 }))).status).toBe(400);
    expect((await t.app.request(`/takes/${id}/morph/actions/trim`, json({ value: 2 }))).status).toBe(400);
    expect(t.trims).toHaveLength(1);
  });

  it("refuses a trim on a draft and when the executor cannot trim", async () => {
    const t = rig();
    const id = await draft(t);
    const res = await t.app.request(`/takes/${id}/morph/actions/trim`, json({ value: 25 }));
    expect(res.status).toBe(409);
    const noTrim = rig({ trim: false });
    const openId = await open(noTrim);
    const refused = await noTrim.app.request(`/takes/${openId}/morph/actions/trim`, json({ value: 25 }));
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as any).error.message).toMatch(/not available/);
  });

  it("exits through the take service only with confirm: true", async () => {
    const t = rig();
    const id = await open(t);
    expect((await t.app.request(`/takes/${id}/morph/actions/exit`, json({}))).status).toBe(400);
    expect(t.executor.exited).toHaveLength(0);
    const res = await t.app.request(`/takes/${id}/morph/actions/exit`, json({ confirm: true }));
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(t.executor.exited).toEqual([{ takeId: id, reason: "owner exited from the morph", source: "owner" }]);
    expect(body.result).toMatchObject({ kind: "exit", dryRun: true, status: "closed" });
    expect(body.morph.live.actions.trim.enabled).toBe(false);
    expect((await t.app.request(`/takes/${id}/morph/actions/exit`, json({ confirm: true }))).status).toBe(409);
  });

  it("changes the check interval to one of the offered options", async () => {
    const t = rig();
    const id = await open(t);
    expect((await t.app.request(`/takes/${id}/morph/actions/set-interval`, json({ value: 1234 }))).status).toBe(400);
    const res = await t.app.request(`/takes/${id}/morph/actions/set-interval`, json({ value: 900 }));
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect((await t.repo.getTake(id))?.intake.checkIntervalSec).toBe(900);
    expect(body.morph.live.checkIntervalSec).toBe(900);
    expect(body.morph.state.checkIntervalSec).toBe(900);
    expect(body.result.message).toMatch(/15 min/);
  });

  it("validates the action id and body; undeclared actions are 404", async () => {
    const t = rig();
    const id = await open(t);
    expect((await t.app.request(`/takes/${id}/morph/actions/withdraw-all`, json({}))).status).toBe(404);
    expect((await t.app.request(`/takes/${id}/morph/actions/BAD!`, json({}))).status).toBe(400);
    expect((await t.app.request(`/takes/${id}/morph/actions/trim`, json({ value: 10, extra: 1 }))).status).toBe(400);
  });

  it("regenerates the morph", async () => {
    const t = rig();
    const id = await draft(t);
    const res = await t.app.request(`/takes/${id}/morph/regenerate`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).morph.revision).toBe(2);
    const viaAction = await t.app.request(`/takes/${id}/morph/actions/regenerate`, json({}));
    expect(((await viaAction.json()) as any).morph.revision).toBe(3);
  });
});
