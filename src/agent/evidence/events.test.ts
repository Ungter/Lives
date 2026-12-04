import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createTestDb } from "../../db/testing.js";
import type { GraphEvent, GraphNode } from "../../shared/schemas.js";
import { createGraphEvents, createPgGraphEvents, encodeWire } from "./events.js";
import { persistGraphOps } from "./store.js";

const TAKE = `0x${"11".repeat(32)}`;
const conviction = (value: number): GraphEvent => ({ kind: "conviction", takeId: TAKE, ts: "2026-01-01T00:00:00.000Z", value, delta: 0 });

describe("createGraphEvents", () => {
  it("delivers to subscribers of the same take only, and unsubscribes", () => {
    const hub = createGraphEvents();
    const a: GraphEvent[] = [];
    const b: GraphEvent[] = [];
    const off = hub.subscribe(TAKE, (e) => a.push(e));
    hub.subscribe("other", (e) => b.push(e));
    hub.publish(TAKE, conviction(0.5));
    off();
    hub.publish(TAKE, conviction(0.4));
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
  });

  it("replays with sequence numbers, honours the limit and survives a throwing subscriber", () => {
    const hub = createGraphEvents({ replayLimit: 3 });
    const got: number[] = [];
    hub.subscribe(TAKE, () => {
      throw new Error("bad client");
    });
    hub.subscribe(TAKE, (e) => e.kind === "conviction" && got.push(e.value));
    for (let i = 1; i <= 5; i++) hub.publish(TAKE, conviction(i / 10));
    expect(got).toEqual([0.1, 0.2, 0.3, 0.4, 0.5]);
    expect(hub.lastSeq(TAKE)).toBe(5);
    expect(hub.replayEntries(TAKE).map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(hub.replay(TAKE, 3)).toHaveLength(2);
    expect(hub.replay("unknown")).toEqual([]);
  });
});

describe("encodeWire", () => {
  it("drops nodes, then ops, from oversized graph_ops events", () => {
    const node = (i: number): GraphNode => ({ id: `f${i}`, takeId: TAKE, type: "finding", content: "x".repeat(400), status: "active", visible: true, parents: [], meta: {} });
    const nodes = Array.from({ length: 30 }, (_, i) => node(i));
    const event: GraphEvent = { kind: "graph_ops", takeId: TAKE, ts: "t", ops: [], nodes };
    const wire = JSON.parse(encodeWire("me", TAKE, event));
    expect(wire.event.nodes).toEqual([]);
    expect(wire.nodeIds).toHaveLength(30);
    expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThan(8000);
    const small = JSON.parse(encodeWire("me", TAKE, conviction(0.3)));
    expect(small.nodeIds).toBeUndefined();
  });
});

const db = await createTestDb();

describe.skipIf(!db)("createPgGraphEvents (postgres LISTEN/NOTIFY)", () => {
  const channel = `ge_${randomBytes(4).toString("hex")}`;
  afterAll(() => db?.drop());

  const until = async (cond: () => boolean, ms = 3000) => {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > ms) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it("relays events between instances without echoing to the sender", async () => {
    const api = createPgGraphEvents({ pool: db!.pool, channel, instanceId: "api" });
    const agent = createPgGraphEvents({ pool: db!.pool, channel, instanceId: "agent" });
    await Promise.all([api.ready(), agent.ready()]);
    const atApi: GraphEvent[] = [];
    const atAgent: GraphEvent[] = [];
    api.subscribe(TAKE, (e) => atApi.push(e));
    agent.subscribe(TAKE, (e) => atAgent.push(e));

    agent.publish(TAKE, conviction(0.42));
    await until(() => atApi.length === 1);
    expect(atApi[0]).toMatchObject({ kind: "conviction", value: 0.42 });
    await new Promise((r) => setTimeout(r, 100));
    expect(atAgent).toHaveLength(1); // local delivery only, no echo
    expect(api.replay(TAKE)).toHaveLength(1);
    await Promise.all([api.stop(), agent.stop()]);
  });

  it("reloads nodes from graph_nodes when the event was too large for NOTIFY", async () => {
    await db!.pool.query("INSERT INTO users (id) VALUES ('u1')");
    await db!.pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd) VALUES ($1, 'u1', 't', 'testnet', 10)", [TAKE]);
    const api = createPgGraphEvents({ pool: db!.pool, channel, instanceId: "api2" });
    const agent = createPgGraphEvents({ pool: db!.pool, channel, instanceId: "agent2" });
    await Promise.all([api.ready(), agent.ready()]);
    const atApi: GraphEvent[] = [];
    api.subscribe(TAKE, (e) => atApi.push(e));
    const ops = Array.from({ length: 25 }, (_, i) => ({ op: "add" as const, node: { type: "dead_end" as const, content: `route ${i} ${"y".repeat(380)}` } }));
    await persistGraphOps(db!.pool, TAKE, ops, { events: agent });
    await until(() => atApi.length === 1);
    const event = atApi[0]!;
    expect(event.kind).toBe("graph_ops");
    if (event.kind === "graph_ops") {
      expect(event.nodes).toHaveLength(25);
      expect(event.nodes[0]!.content).toContain("route 0");
    }
    await Promise.all([api.stop(), agent.stop()]);
  });
});
