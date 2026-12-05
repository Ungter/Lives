import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createTestApi } from "../api/testing.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { hashJson } from "../lib/hash.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { HcsEnvelope, HcsMessageType } from "../shared/schemas.js";
import { renderLeaderboard } from "./format.js";
import { computeLeaderboard, valueMicros } from "./score.js";
import { createMemoryTimelineSource, createMirrorTimelineSource } from "./sources.js";
import type { ComputeOptions, PriceBook, TimelineData, TimelineMessage } from "./types.js";

const BOOK: PriceBook = { decimals: { USDC: 6, SAUCE: 6, HBAR: 8 }, stable: ["USDC"] };
const OPTS: ComputeOptions = { network: "testnet", source: "memory", prices: BOOK };
const T0 = Date.parse("2026-03-01T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

let seqCounter = 0;
function msg(type: HcsMessageType, takeId: string | undefined, ms: number, body: Record<string, unknown>, extra: { refs?: Record<string, unknown>; dryRun?: boolean; topic?: string } = {}): TimelineMessage {
  const envelope = buildEnvelope({ type, ...(takeId ? { takeId } : {}), ts: iso(ms), body: body as never, ...(extra.refs ? { refs: extra.refs as never } : {}) });
  return { topicId: extra.topic ?? "0.0.500", seq: ++seqCounter, envelope, dryRun: extra.dryRun ?? false };
}

interface TakeSpec {
  id: string;
  cost: number; // USD
  proceeds?: number; // undefined = still open
  start?: number;
  post?: string;
  reason?: string;
}

function take(spec: TakeSpec): TimelineMessage[] {
  const start = T0 + (spec.start ?? 0);
  const out: TimelineMessage[] = [
    msg("TAKE_OPENED", spec.id, start, { status: "open" }, spec.post ? { refs: { post: spec.post } } : {}),
    msg("LEG_EXECUTED", spec.id, start + 1_000, { stepId: "s1", legId: "l1", status: "settled", txId: `0.0.1@${spec.id}.1`, amounts: { "out:USDC": String(Math.round(spec.cost * 1e6)), "in:SAUCE": "1000000" } }),
    msg("CONVICTION", spec.id, start + 2_000, { previous: 0.5, value: 0.7, delta: 0.2 }),
    msg("CONVICTION", spec.id, start + 3_000, { previous: 0.7, value: 0.4, delta: -0.3 }),
  ];
  if (spec.proceeds !== undefined) {
    out.push(msg("EXIT", spec.id, start + 60_000, { reason: spec.reason ?? "priceCross", source: "rule", pct: 100, status: "closed", amounts: { "in:USDC": String(Math.round(spec.proceeds * 1e6)), "out:SAUCE": "1000000" }, txIds: [`0.0.1@${spec.id}.2`] }));
  }
  return out;
}

const board = (messages: TimelineMessage[], extra: Partial<TimelineData> = {}, opts: Partial<ComputeOptions> = {}) => computeLeaderboard({ messages, ...extra }, { ...OPTS, ...opts });

describe("valueMicros", () => {
  it("values stable assets at 1 USD, others from the price book, and refuses what it cannot price", () => {
    expect(valueMicros({ "in:USDC": "2500000" }, "in", BOOK)).toBe(2_500_000n);
    expect(valueMicros({ "in:USDC": "2500000", "out:SAUCE": "5" }, "in", BOOK)).toBe(2_500_000n);
    expect(valueMicros({ "in:HBAR": "100000000" }, "in", BOOK)).toBeUndefined();
    expect(valueMicros({ "in:HBAR": "100000000" }, "in", { ...BOOK, usd: { HBAR: 0.1 } })).toBe(100_000n);
    expect(valueMicros({ "in:XYZ": "1" }, "in", BOOK)).toBeUndefined();
    expect(valueMicros(undefined, "out", BOOK)).toBe(0n);
  });
});

describe("computeLeaderboard", () => {
  it("scores a closed take: pnl, return, duration, kill reason, conviction trajectory", () => {
    const b = board(take({ id: "t1", cost: 100, proceeds: 112.5, reason: "kill condition priceCross" }));
    expect(b.takes).toHaveLength(1);
    expect(b.takes[0]).toMatchObject({
      takeId: "t1", state: "closed", costMicros: 100_000_000, proceedsMicros: 112_500_000, pnlMicros: 12_500_000, pnlUsd: 12.5, returnPct: 0.125,
      win: true, durationSec: 60, killReason: "kill condition priceCross", exitSource: "rule",
    });
    expect(b.takes[0]!.conviction).toMatchObject({ start: 0.5, end: 0.4, min: 0.4, max: 0.7 });
    expect(b.agents[0]).toMatchObject({ id: "agent", takes: 1, closed: 1, wins: 1, winRate: 1, totalPnlUsd: 12.5, totalPnlPct: 0.125, avgPnlPct: 0.125 });
    expect(b.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("an open take is counted but has no realized pnl; a loss is not a win", () => {
    const b = board([...take({ id: "open", cost: 50 }), ...take({ id: "lost", cost: 100, proceeds: 80 })]);
    expect(b.takes.find((t) => t.takeId === "open")).toMatchObject({ state: "open", pnlMicros: null, win: null });
    expect(b.takes.find((t) => t.takeId === "lost")).toMatchObject({ state: "closed", pnlMicros: -20_000_000, returnPct: -0.2, win: false });
    expect(b.agents[0]).toMatchObject({ takes: 2, closed: 1, open: 1, wins: 0, losses: 1, winRate: 0, totalPnlUsd: -20, worstTakePct: -0.2 });
  });

  it("includes trim proceeds in the realized pnl", () => {
    const messages = [
      ...take({ id: "tr", cost: 100, proceeds: 70 }),
      msg("TRIM", "tr", T0 + 30_000, { pct: 25, source: "agent", reason: "conviction fell", amounts: { "in:USDC": "40000000" } }),
    ];
    const t = board(messages).takes[0]!;
    expect(t).toMatchObject({ trims: 1, proceedsMicros: 110_000_000, pnlMicros: 10_000_000 });
  });

  it("worst drawdown follows cumulative pnl in close order", () => {
    const b = board([
      ...take({ id: "a", cost: 100, proceeds: 130, start: 0 }), // +30
      ...take({ id: "b", cost: 100, proceeds: 60, start: 100_000 }), // -40
      ...take({ id: "c", cost: 100, proceeds: 90, start: 200_000 }), // -10
      ...take({ id: "d", cost: 100, proceeds: 160, start: 300_000 }), // +60
    ]);
    const s = b.agents[0]!;
    expect(s.totalPnlUsd).toBe(40);
    expect(s.worstDrawdownUsd).toBe(50);
    expect(s.worstDrawdownPct).toBe(0.125);
    expect(s.worstTakePct).toBe(-0.4);
  });

  it("attributes takes to authors: handle, X user id, post id, app user", () => {
    const messages = [...take({ id: "h", cost: 10, proceeds: 12, post: "900" }), ...take({ id: "x", cost: 10, proceeds: 9 }), ...take({ id: "p", cost: 10, proceeds: 11, post: "901" }), ...take({ id: "u", cost: 10, proceeds: 10.5 }), ...take({ id: "n", cost: 10, proceeds: 10.1 })];
    const b = board(messages, {
      handles: { "900": "@Alice" },
      origins: { x: { xUserId: "777" }, u: { userId: "bob" } },
    });
    expect(b.authors.map((a) => a.id).sort()).toEqual(["@alice", "app:bob", "post:901", "unattributed", "x:777"]);
    expect(b.authors.find((a) => a.id === "@alice")).toMatchObject({ takes: 1, totalPnlUsd: 2 });
    expect(b.takes.find((t) => t.takeId === "h")!.authorId).toBe("@alice");
  });

  it("two copies of the same message count once", () => {
    const base = take({ id: "d", cost: 100, proceeds: 120 });
    const dup = base.map((m) => ({ ...m, seq: m.seq + 10_000 }));
    expect(board([...base, ...dup]).takes[0]!.pnlMicros).toBe(20_000_000);
  });

  it("excludes takes it cannot trust or price, with the reason", () => {
    const tampered = take({ id: "tamper", cost: 100, proceeds: 150 }).map((m, i) => ({ ...m, hash: i === 1 ? "sha256:" + "0".repeat(64) : hashJson(m.envelope) }));
    const txBad = take({ id: "txbad", cost: 100, proceeds: 150 });
    const noExitAmounts = [...take({ id: "noamt", cost: 100 }), msg("EXIT", "noamt", T0 + 90_000, { reason: "r", source: "rule", status: "closed" })];
    const hbarCost = [msg("LEG_EXECUTED", "hbar", T0, { stepId: "s", status: "settled", amounts: { "out:HBAR": "100000000" } }), msg("EXIT", "hbar", T0 + 5_000, { status: "closed", amounts: { "in:USDC": "1" } })];
    const b = board([...tampered, ...txBad, ...noExitAmounts, ...hbarCost], { txStatus: { "0.0.1@txbad.1": "failed", "0.0.1@txbad.2": "ok" } });
    const by = (id: string) => b.takes.find((t) => t.takeId === id)!;
    expect(by("tamper")).toMatchObject({ state: "excluded", reasons: ["hash_mismatch"] });
    expect(by("txbad")).toMatchObject({ state: "excluded", reasons: ["tx_failed:0.0.1@txbad.1"] });
    expect(by("noamt").reasons).toEqual(["proceeds_missing"]);
    expect(by("hbar").reasons).toEqual(["cost_unpriced"]);
    expect(b.counts).toMatchObject({ takes: 4, excluded: 4, closed: 0 });
    expect(b.agents[0]).toMatchObject({ takes: 0, winRate: null, totalPnlPct: null });
  });

  it("flags objects whose hashes do not match the envelope (verifyHashes)", () => {
    const thesis = { direction: "long" };
    const ok = msg("THESIS", "o", T0, {});
    const withHash = { ...ok, envelope: { ...ok.envelope, hashes: { thesis: hashJson(thesis) } } as HcsEnvelope };
    const rest = take({ id: "o", cost: 10, proceeds: 11 });
    expect(board([withHash, ...rest], { objects: { o: { thesis: [thesis] } } }).takes[0]!.state).toBe("closed");
    expect(board([withHash, ...rest], { objects: { o: { thesis: [{ direction: "short" }] } } }).takes[0]!.reasons).toEqual(["object_mismatch:thesis"]);
  });

  it("scores the Skeptic fade as the other side of a closed take", () => {
    const fade = (id: string, takeId: string, amountUsd: number) => msg("SKEPTIC_REVIEW", undefined, T0 + 1_000, { phase: "fade_opened", paper: true, fadeId: id, takeId, identity: "42", amountUsd }, { topic: "0.0.600" });
    const b = board([...take({ id: "w", cost: 100, proceeds: 120 }), ...take({ id: "l", cost: 100, proceeds: 70 }), ...take({ id: "o", cost: 100 }), fade("f1", "w", 50), fade("f2", "l", 50), fade("f3", "o", 50), fade("f4", "ghost", 50)]);
    const sk = b.agents.find((a) => a.id === "skeptic:42")!;
    expect(sk).toMatchObject({ kind: "skeptic", takes: 3, closed: 2, open: 1, wins: 1, totalPnlUsd: 5 }); // -0.2*50 + 0.3*50
    expect(b.counts).toMatchObject({ fades: 4, unscoredFades: 1 });
    expect(renderLeaderboard(b)).toContain("skeptic:42");
  });

  it("dry-run takes are flagged", () => {
    const m = take({ id: "dry", cost: 10, proceeds: 11 }).map((x) => ({ ...x, dryRun: true }));
    expect(board(m).takes[0]!.dryRun).toBe(true);
    expect(board(m).counts.dryRunTakes).toBe(1);
  });
});

describe("leaderboard properties", () => {
  const specArb = fc.uniqueArray(
    fc.record({
      id: fc.stringMatching(/^[a-z]{3,8}$/),
      cost: fc.integer({ min: 1, max: 5_000 }),
      proceeds: fc.option(fc.integer({ min: 0, max: 10_000 }), { nil: undefined }),
      start: fc.integer({ min: 0, max: 5_000_000 }),
      post: fc.option(fc.constantFrom("100", "101", "102"), { nil: undefined }),
    }),
    { selector: (s) => s.id, minLength: 1, maxLength: 8 },
  );
  const handles = { "100": "alice", "101": "bob" };

  it("the order of messages (within and across takes) does not change the board", () => {
    fc.assert(
      fc.property(specArb, fc.infiniteStream(fc.nat()), (specs, rnd) => {
        const messages = specs.flatMap((s) => take(s));
        const shuffled = [...messages];
        const it = rnd[Symbol.iterator]();
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = it.next().value! % (i + 1);
          [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
        }
        expect(board(shuffled, { handles }).hash).toBe(board(messages, { handles }).hash);
      }),
      { numRuns: 60 },
    );
  });

  it("pnl sign follows proceeds minus cost, and win means pnl > 0", () => {
    fc.assert(
      fc.property(specArb, (specs) => {
        const b = board(specs.flatMap((s) => take(s)));
        for (const s of specs) {
          const t = b.takes.find((x) => x.takeId === s.id)!;
          if (s.proceeds === undefined) {
            expect(t.state).toBe("open");
            continue;
          }
          expect(Math.sign(t.pnlMicros!)).toBe(Math.sign(s.proceeds - s.cost));
          expect(t.win).toBe(s.proceeds > s.cost);
          expect(t.pnlMicros).toBe((s.proceeds - s.cost) * 1_000_000);
        }
      }),
      { numRuns: 60 },
    );
  });

  it("aggregation sums: authors, agent and takes all add up to the same totals", () => {
    fc.assert(
      fc.property(specArb, (specs) => {
        const b = board(specs.flatMap((s) => take(s)), { handles });
        const closed = b.takes.filter((t) => t.state === "closed");
        const totalPnl = closed.reduce((s, t) => s + t.pnlMicros!, 0);
        const totalCost = closed.reduce((s, t) => s + t.costMicros!, 0);
        expect(b.agents[0]!.totalPnlMicros).toBe(totalPnl);
        expect(b.agents[0]!.totalCostMicros).toBe(totalCost);
        expect(b.authors.reduce((s, a) => s + a.totalPnlMicros, 0)).toBe(totalPnl);
        expect(b.authors.reduce((s, a) => s + a.closed, 0)).toBe(closed.length);
        expect(b.authors.reduce((s, a) => s + a.takes, 0)).toBe(b.counts.takes - b.counts.excluded);
        for (const a of b.authors) expect(a.wins + a.losses).toBe(a.closed);
      }),
      { numRuns: 60 },
    );
  });
});

describe("sources", () => {
  it("the memory source feeds the scorer", async () => {
    const data = await createMemoryTimelineSource({ messages: take({ id: "m", cost: 10, proceeds: 11 }) }).load();
    expect(board(data.messages).takes).toHaveLength(1);
  });

  it("the mirror source reads the agent topic, follows referenced take topics and cross-checks transactions", async () => {
    const take1 = take({ id: "mt", cost: 100, proceeds: 110, topic: "0.0.700" } as never).map((m) => ({ ...m, topicId: "0.0.700" }));
    const agentMsg = msg("POLICY_SET", undefined, T0 - 1_000, { takeTopic: "0.0.700" }, { topic: "0.0.500" });
    const entries = (topicId: string) =>
      (topicId === "0.0.500" ? [agentMsg] : take1).map((m) => ({ topicId: m.topicId, seq: m.seq, consensusTimestamp: "1.000000001", text: JSON.stringify(m.envelope), envelope: m.envelope }));
    const read: string[] = [];
    const checked: string[] = [];
    const mirror = {
      getTransaction: async (id: string) => {
        checked.push(id);
        return id.endsWith(".2") ? [{ transaction_id: id, consensus_timestamp: "1", name: "X", result: "INSUFFICIENT_GAS" }] : [{ transaction_id: id, consensus_timestamp: "1", name: "X", result: "SUCCESS" }];
      },
    } as unknown as MirrorClient;
    const source = createMirrorTimelineSource({ mirror, topics: ["0.0.500"], verifyTxs: true, readTimeline: async (t) => (read.push(t), entries(t)) });
    const data = await source.load();
    expect(read).toEqual(["0.0.500", "0.0.700"]);
    expect(checked.sort()).toEqual(["0.0.1@mt.1", "0.0.1@mt.2"]);
    const b = computeLeaderboard(data, { ...OPTS, source: "mirror" });
    expect(b.takes[0]).toMatchObject({ state: "excluded", reasons: ["tx_failed:0.0.1@mt.2"] });
    // the same take without the failing transaction is scored
    const good = computeLeaderboard({ ...data, txStatus: { "0.0.1@mt.1": "ok", "0.0.1@mt.2": "ok" } }, OPTS);
    expect(good.takes[0]).toMatchObject({ state: "closed", pnlUsd: 10 });
  });

  it("a read error on a discovered topic is skipped, on a required topic it throws", async () => {
    const agentMsg = msg("POLICY_SET", undefined, T0, { topicId: "0.0.701" });
    const read = async (t: string) => {
      if (t === "0.0.701") throw new Error("404");
      return [{ topicId: t, seq: 1, consensusTimestamp: "1.1", text: "", envelope: agentMsg.envelope }];
    };
    const mirror = {} as MirrorClient;
    expect((await createMirrorTimelineSource({ mirror, topics: ["0.0.500"], readTimeline: read }).load()).messages).toHaveLength(1);
    await expect(createMirrorTimelineSource({ mirror, topics: ["0.0.701"], readTimeline: read }).load()).rejects.toThrow("404");
  });
});

describe("GET /leaderboard", () => {
  it("serves the board and validates the query", async () => {
    const calls: unknown[] = [];
    const fake = { compute: async (req?: unknown) => (calls.push(req), board(take({ id: "api", cost: 10, proceeds: 12 }))) };
    const t = createTestApi({ overrides: { leaderboard: fake } });
    const res = await t.app.request("/leaderboard?source=mirror&network=testnet&topic=0.0.1,0.0.2&verifyTxs=1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hash: string; agents: { id: string }[] };
    expect(body.agents[0]!.id).toBe("agent");
    expect(body.hash).toMatch(/^sha256:/);
    expect(calls[0]).toEqual({ network: "testnet", source: "mirror", topics: ["0.0.1", "0.0.2"], verifyTxs: true });
    expect((await t.app.request("/leaderboard?source=nope")).status).toBe(400);
    expect((await t.app.request("/leaderboard?topic=abc")).status).toBe(400);
  });
});
