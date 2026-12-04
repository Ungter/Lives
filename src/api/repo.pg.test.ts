import { afterAll, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { hashJson } from "../lib/hash.js";
import { makeTakeId } from "../shared/ids.js";
import { createPgTakeRepo } from "./repo.pg.js";
import { createTestApi, sampleThesis, samplePlan } from "./testing.js";

const db = await createTestDb();
afterAll(() => db?.drop());

describe.skipIf(!db)("createPgTakeRepo (local Postgres)", () => {
  const repo = () => createPgTakeRepo(db!.pool);

  async function seedTake(amountUsd = 50) {
    const r = repo();
    await r.ensureUser("default");
    const id = makeTakeId();
    await r.insertTake({ id, userId: "default", text: "long HBAR", network: "testnet", amountUsd, riskDialOverride: 2, intake: { questions: [], clarifications: [], approval: "none", condition: { pair: "HBAR/USD", op: "<", level: 0.05 } } });
    const basket = samplePlan({ takeId: id as never, thesis: sampleThesis, profile: undefined as never, riskDial: 1, network: "testnet", amountUsd });
    await r.saveCompiled(id, { thesis: sampleThesis, thesisHash: hashJson(sampleThesis), killConditions: sampleThesis.killConditions, legs: basket.legs, plan: basket.plan });
    return { r, id };
  }

  it("ensureUser seeds the user and reports the default autonomy level", async () => {
    const r = repo();
    expect(await r.ensureUser("dev-user")).toEqual({ autonomyLevel: "threshold" });
    expect(await r.ensureUser("dev-user")).toEqual({ autonomyLevel: "threshold" });
  });

  it("round-trips a take with thesis, kill conditions, legs, plan and intake", async () => {
    const { r, id } = await seedTake();
    const take = (await r.getTake(id))!;
    expect(take).toMatchObject({ id, userId: "default", status: "draft", network: "testnet", amountUsd: 50, riskDialOverride: 2 });
    expect(take.thesis).toEqual(sampleThesis);
    expect(take.thesisHash).toBe(hashJson(sampleThesis));
    expect(take.plan?.steps[0]?.id).toBe("s1");
    expect(take.legs[0]).toMatchObject({ id: "leg1", asset: "HBAR", weight: 1, status: "planned" });
    expect(take.intake.condition).toEqual({ pair: "HBAR/USD", op: "<", level: 0.05 });
    const kills = await r.killConditions(id);
    expect(kills.map((k) => k.condition.kind)).toEqual(["priceCross", "evidence"]);
    expect(kills[0]).toMatchObject({ enforcement: "offchain", status: "active" });
    expect(await r.getTake(`0x${"11".repeat(32)}`)).toBeUndefined();
  });

  it("recompiling replaces legs and kill conditions", async () => {
    const { r, id } = await seedTake();
    const thesis = { ...sampleThesis, killConditions: [{ kind: "timeAfter" as const, unix: 1_900_000_000 }] };
    const basket = samplePlan({ takeId: id as never, thesis, profile: undefined as never, riskDial: 1, network: "testnet", amountUsd: 50 });
    await r.saveCompiled(id, { thesis, thesisHash: hashJson(thesis), killConditions: thesis.killConditions, legs: basket.legs, plan: basket.plan });
    expect((await r.killConditions(id)).map((k) => k.condition.kind)).toEqual(["timeAfter"]);
    expect((await r.getTake(id))!.legs).toHaveLength(1);
  });

  it("updates status (closed_at on terminal states), hcs topic and intake; lists with the approval display status", async () => {
    const { r, id } = await seedTake();
    await r.setHcsTopic(id, "0.0.9123456789");
    await r.setIntake(id, { questions: [], clarifications: ["below 0.04"], approval: "awaiting_approval" });
    let take = (await r.getTake(id))!;
    expect(take.hcsTopic).toBe("0.0.9123456789");
    expect(take.intake).toMatchObject({ clarifications: ["below 0.04"], approval: "awaiting_approval" });
    let list = await r.listTakes("default", { limit: 50 });
    expect(list.find((x) => x.id === id)).toMatchObject({ displayStatus: "awaiting_approval", direction: "long", legCount: 1, amountUsd: 50 });

    await r.setStatus(id, "closed");
    take = (await r.getTake(id))!;
    expect(take.status).toBe("closed");
    expect(take.closedAt).toBeDefined();
    list = await r.listTakes("default", { limit: 50, status: "open" });
    expect(list.find((x) => x.id === id)).toBeUndefined();
  });

  it("reads executions, graph (nodes, link ops, conviction history) and local HCS rows", async () => {
    const { r, id } = await seedTake();
    const q = db!.pool.query.bind(db!.pool);
    await q("INSERT INTO executions (take_id, step_id, idempotency_key, tx_id, kind, status, dry_run) VALUES ($1,'s1',$2,'0.0.1@1.1','evm','settled',false)", [id, `${id}:s1`]);
    await q("INSERT INTO graph_nodes (take_id,node_id,type,content,status,visible,parents,meta) VALUES ($1,'goal','goal','HBAR up','active',true,'{}','{}')", [id]);
    await q("INSERT INTO graph_nodes (take_id,node_id,type,content,status,visible,parents,meta) VALUES ($1,'h1','hypothesis','holds 0.04','disproved',true,'{goal}','{}')", [id]);
    await q(`INSERT INTO graph_nodes (take_id,node_id,type,content,source,status,visible,parents,meta) VALUES ($1,'f1','finding','ETF outflow','{"type":"news"}','active',true,'{}','{"bearsOn":["h1"],"polarity":-1,"strength":0.7}')`, [id]);
    await q("INSERT INTO graph_nodes (take_id,node_id,type,content,status,visible,parents,meta) VALUES ($1,'gone','finding','folded','active',false,'{goal}','{}')", [id]);
    await q("INSERT INTO graph_ops (take_id, op) VALUES ($1, $2)", [id, JSON.stringify({ op: "link", from: "goal", to: "f1", relation: "motivates" })]);
    await q("INSERT INTO conviction_history (take_id,value,delta,finding_id) VALUES ($1,0.5,0,NULL),($1,0.38,-0.12,'f1')", [id]);
    await q("INSERT INTO hcs_messages (topic,seq,type,take_id,hash,dry_run,envelope) VALUES ('0.0.9123456789',9000001,'THESIS',$1,'sha256:abc',true,'{\"v\":1}')", [id]);

    const execs = await r.executions(id);
    expect(execs).toEqual([expect.objectContaining({ stepId: "s1", status: "settled", txId: "0.0.1@1.1", dryRun: false, kind: "evm" })]);

    const g = await r.graph(id);
    expect(g.nodes.map((n) => n.id).sort()).toEqual(["f1", "goal", "h1"]);
    expect(g.nodes.find((n) => n.id === "h1")?.status).toBe("disproved");
    expect(g.edges).toEqual(
      expect.arrayContaining([
        { from: "goal", to: "h1" },
        { from: "goal", to: "f1", relation: "motivates" },
        { from: "f1", to: "h1", relation: "bears_on" },
      ]),
    );
    expect(g.conviction).toBeCloseTo(0.38);
    expect(g.history).toHaveLength(2);

    expect(await r.localHcs(id)).toEqual([expect.objectContaining({ topic: "0.0.9123456789", seq: 9_000_001, type: "THESIS", dryRun: true })]);
  });

  it("serves compose -> confirm end to end over the Postgres repo", async () => {
    const t = createTestApi({ overrides: { repo: repo(), hcs: createMockHcsPublisher() } });
    const res = await t.app.request("/takes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "HBAR up", amountUsd: 25 }) });
    expect(res.status).toBe(201);
    const { take } = (await res.json()) as { take: { id: string } };
    const confirmed = await t.app.request(`/takes/${take.id}/confirm`, { method: "POST" });
    expect(((await confirmed.json()) as { kind: string }).kind).toBe("executed");
    const fresh = (await repo().getTake(take.id))!;
    expect(fresh.thesis?.direction).toBe("long");
    expect(fresh.hcsTopic).toBeDefined();
  });
});
