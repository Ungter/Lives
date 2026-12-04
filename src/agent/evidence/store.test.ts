import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../../db/testing.js";
import { createMockLlm } from "../../llm/models.js";
import type { GraphEvents } from "../../shared/ports.js";
import type { GraphEvent, GraphOp } from "../../shared/schemas.js";
import { appendTurn, foldOldTurns, loadHistory, renderHistory, unfoldTurns } from "./history.js";
import { convictionSeries, loadGraphState, persistGraphOps, recordConviction } from "./store.js";

const db = await createTestDb();
const TAKE = `0x${"cd".repeat(32)}`;

describe.skipIf(!db)("evidence store (postgres)", () => {
  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id) VALUES ('u1')");
    await db!.pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd) VALUES ($1, 'u1', 'bearish HBAR', 'testnet', 100)", [TAKE]);
  });
  afterAll(() => db?.drop());

  const ops: GraphOp[] = [
    { op: "add", node: { type: "goal", content: "Bearish HBAR" } },
    { op: "add", node: { type: "hypothesis", content: "HBAR holds 0.045", parents: ["g1"] } },
    { op: "add", node: { type: "finding", content: "oracle 0.046", source: { type: "oracle", ref: "HBAR/USD" }, meta: { polarity: 1, strength: 0.4 } } },
    { op: "link", from: "f1", to: "h1", relation: "supports" },
  ];

  it("persists nodes, the op log (applied and rejected) and publishes a graph_ops event", async () => {
    const seen: GraphEvent[] = [];
    const events: GraphEvents = { publish: (_t, e) => void seen.push(e), subscribe: () => () => undefined };
    const result = await persistGraphOps(db!.pool, TAKE, [...ops, { op: "edit", id: "nope", patch: { content: "x" } }], { events });
    expect(result.applied).toHaveLength(4);
    expect(result.rejected).toHaveLength(1);

    const state = await loadGraphState(db!.pool, TAKE);
    expect(Object.keys(state.nodes).sort()).toEqual(["f1", "g1", "h1"]);
    expect(state.nodes.h1!.parents).toEqual(["g1", "f1"]);
    expect(state.edges).toContainEqual({ from: "f1", to: "h1", relation: "supports" });
    expect(state.nodes.f1!.meta).toMatchObject({ polarity: 1, strength: 0.4 });

    const log = await db!.pool.query("SELECT applied, reject_reason FROM graph_ops WHERE take_id = $1 ORDER BY id", [TAKE]);
    expect(log.rows.map((r) => r.applied)).toEqual([true, true, true, true, false]);
    expect(log.rows[4].reject_reason).toMatch(/unknown node/);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: "graph_ops", takeId: TAKE });
  });

  it("continues from stored state: ids keep counting, edits and removals persist", async () => {
    const r = await persistGraphOps(db!.pool, TAKE, [
      { op: "add", node: { type: "finding", content: "news: ETF outflows", source: { type: "news", ref: "https://example.com/a" } } },
      { op: "edit", id: "h1", patch: { status: "disproved" } },
      { op: "remove", id: "f1" },
    ]);
    expect(r.applied).toHaveLength(3);
    expect(r.removed).toEqual(["f1"]);
    const state = await loadGraphState(db!.pool, TAKE);
    expect(Object.keys(state.nodes).sort()).toEqual(["f2", "g1", "h1"]);
    expect(state.nodes.h1).toMatchObject({ status: "disproved", parents: ["g1"] });
  });

  it("is safe under concurrent writers (advisory lock): ids stay unique", async () => {
    const adds = Array.from({ length: 6 }, (_, i): GraphOp => ({ op: "add", node: { type: "dead_end", content: `route ${i} failed` } }));
    await Promise.all(adds.map((op) => persistGraphOps(db!.pool, TAKE, [op])));
    const state = await loadGraphState(db!.pool, TAKE);
    expect(Object.keys(state.nodes).filter((id) => id.startsWith("x"))).toHaveLength(6);
  });

  it("stores conviction history and loads the latest value into the state", async () => {
    await recordConviction(db!.pool, TAKE, 0.62, 0.12, "f2");
    await recordConviction(db!.pool, TAKE, 0.55, -0.07);
    expect((await loadGraphState(db!.pool, TAKE)).conviction).toBeCloseTo(0.55);
    const series = await convictionSeries(db!.pool, TAKE);
    expect(series.map((s) => s.value)).toEqual([0.62, 0.55]);
    expect(series[0]!.findingId).toBe("f2");
  });

  it("folds old bulky history turns with the small model and restores them", async () => {
    const bulky = { receipt: "0x" + "ab".repeat(1500) };
    for (let i = 0; i < 6; i++) await appendTurn(db!.pool, TAKE, i % 2 === 0 ? bulky : { note: `short ${i}` });
    const llm = createMockLlm({ texts: ["Swap receipt: 1000 HBAR -> SAUCE ok\nsecond line", "Swap receipt again", "Swap receipt third"] });
    const folded = await foldOldTurns({ db: db!.pool, llm }, TAKE, { keepRecent: 2 });
    expect(folded).toEqual([1, 3]);
    expect(llm.textCalls.every((c) => c.tier === "small")).toBe(true);
    const text = await renderHistory(db!.pool, TAKE);
    expect(text).toContain("[folded turn 1] Swap receipt: 1000 HBAR -> SAUCE ok second line");
    expect(text.split("\n").slice(0, 4).join("\n")).not.toContain("ab".repeat(100));
    expect(text).toContain("short 1");

    await unfoldTurns(db!.pool, TAKE, [1]);
    const turns = await loadHistory(db!.pool, TAKE);
    expect(turns[0]).toMatchObject({ folded: false, raw: bulky });
    expect(turns[2]).toMatchObject({ folded: true });
    expect(await foldOldTurns({ db: db!.pool, llm }, TAKE, { keepRecent: 2 })).toEqual([1]); // only the unfolded bulky one is re-folded
  });
});
