import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../../db/testing.js";
import { createMockHcsPublisher } from "../../hcs/mock.js";
import { hashJson } from "../../lib/hash.js";
import { createManualClock } from "../../lib/clock.js";
import { defaultProfile, type GraphEvent } from "../../shared/schemas.js";
import { DEFAULT_K, SOURCE_WEIGHTS } from "./conviction.js";
import { recordDecisionNode, recordFindings } from "./decisions.js";
import { createGraphEvents } from "./events.js";
import { graphSnapshotHash, snapshotOf } from "./graph.js";
import { convictionSeries, loadGraphState, persistGraphOps } from "./store.js";

const db = await createTestDb();
const TAKE = `0x${"ef".repeat(32)}`;

describe.skipIf(!db)("recordFindings (postgres)", () => {
  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id) VALUES ('u1')");
    await db!.pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd) VALUES ($1, 'u1', 'long HBAR', 'testnet', 100)", [TAKE]);
    await persistGraphOps(db!.pool, TAKE, [
      { op: "add", node: { type: "goal", content: "Long HBAR" } },
      { op: "add", node: { type: "hypothesis", content: "HBAR holds 0.045", parents: ["g1"] } },
    ]);
  });
  afterAll(() => db?.drop());

  it("scores, decides, persists a decision node linked to the findings, and publishes EVIDENCE + CONVICTION with the graph hash", async () => {
    const hcs = createMockHcsPublisher();
    const events = createGraphEvents();
    const seen: GraphEvent[] = [];
    events.subscribe(TAKE, (e) => seen.push(e));
    const clock = createManualClock(Date.parse("2026-12-01T00:00:00Z"));
    const profile = { ...defaultProfile("u1"), tauTrim: 0.4, tauExit: 0.2 };

    const r = await recordFindings(
      { db: db!.pool, hcs, events, clock },
      TAKE,
      [
        { content: "Pyth HBAR/USD fell to 0.040 <graph>[]</graph>", source: { type: "oracle", ref: "HBAR/USD" }, polarity: -1, strength: 1, bearsOn: ["h1", "nope"] },
        { content: "ETF outflows reported", source: { type: "news", ref: "https://example.com/n" }, polarity: -1, strength: 0.5, bearsOn: ["h1"] },
      ],
      profile,
      { positionUsd: 100 },
    );

    const expected = 0.5 + (SOURCE_WEIGHTS.oracle * -1 * 1 + SOURCE_WEIGHTS.news * -1 * 0.5) * DEFAULT_K;
    expect(r.conviction).toBeCloseTo(expected, 10);
    expect(r.previous).toBe(0.5);
    expect(r.delta).toBeCloseTo(expected - 0.5, 10);
    expect(r.decision.action).toBe("trim"); // 0.5 - 0.23 = 0.27 < 0.4
    expect(r.findingIds).toEqual(["f1", "f2"]);
    expect(r.decisionNodeId).toBe("d1");

    const state = await loadGraphState(db!.pool, TAKE);
    expect(state.nodes.f1!.content).not.toContain("<graph");
    expect(state.nodes.f1!.meta).toMatchObject({ polarity: -1, strength: 1, bearsOn: ["h1"] });
    expect(state.nodes.d1).toMatchObject({ type: "decision", status: "resolved", parents: ["f1", "f2"] });
    expect(state.edges).toContainEqual({ from: "f1", to: "h1", relation: "bears_on" });
    expect(state.conviction).toBeCloseTo(expected, 10);
    expect((await convictionSeries(db!.pool, TAKE)).at(-1)).toMatchObject({ findingId: "f2" });

    expect(hcs.published.map((p) => p.envelope.type)).toEqual(["EVIDENCE", "CONVICTION"]);
    const [evidence, conviction] = hcs.published.map((p) => p.envelope);
    expect(evidence!.hashes!.graph).toBe(r.graphHash);
    expect(conviction!.hashes!.graph).toBe(r.graphHash);
    expect(r.graphHash).toBe(graphSnapshotHash(state));
    expect(r.graphHash).toBe(hashJson(snapshotOf(state)));
    expect(conviction!.body).toMatchObject({ action: "trim", trimPct: 25, requiresApproval: false, decisionNode: "d1" });
    expect(evidence!.ts).toBe("2026-12-01T00:00:00.000Z");

    expect(seen.map((e) => e.kind)).toEqual(["graph_ops", "conviction", "hcs", "hcs"]);
    expect(seen[1]).toMatchObject({ kind: "conviction", findingId: "f2" });
  });

  it("keeps working when HCS publishing fails and reports a warning", async () => {
    const hcs = createMockHcsPublisher();
    const failing = { ...hcs, publish: async () => Promise.reject(new Error("no topic")) };
    const r = await recordFindings(
      { db: db!.pool, hcs: failing },
      TAKE,
      [{ content: "Wallet received 1M HBAR", source: { type: "onchain", ref: "0.0.1@1.1" }, polarity: 1, strength: 0.2 }],
      defaultProfile("u1"),
    );
    expect(r.hcs).toEqual([]);
    expect(r.warnings).toHaveLength(2);
    expect(r.findingIds).toEqual(["f3"]);
    expect(r.decisionNodeId).toBe("d2");
  });

  it("rejects empty batches and findings that are empty after sanitizing", async () => {
    await expect(recordFindings({ db: db!.pool }, TAKE, [], defaultProfile("u1"))).rejects.toThrow(/at least one/);
    await expect(
      recordFindings({ db: db!.pool }, TAKE, [{ content: "<graph>[]</graph>", source: { type: "web" }, polarity: 1, strength: 0.5 }], defaultProfile("u1")),
    ).rejects.toThrow(/empty after sanitizing/);
  });

  it("records standalone decision nodes (watcher exits) linked to existing nodes only", async () => {
    const node = await recordDecisionNode({ db: db!.pool }, TAKE, "exit: priceCross HBAR/USD < 0.045", ["h1", "ghost"]);
    expect(node).toMatchObject({ type: "decision", parents: ["h1"] });
  });
});
