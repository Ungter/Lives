import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakeExecutor, createFakeGraphEvents, samplePlan, sampleThesis } from "../api/testing.js";
import { createPgTakeRepo } from "../api/repo.pg.js";
import { createTakeService } from "../api/service.js";
import { getCatalog } from "../catalog/index.js";
import { createTestDb, type TestDb } from "../db/testing.js";
import { createMockHcsPublisher } from "../hcs/mock.js";
import { makeTakeId, takeSeedForPost } from "../shared/ids.js";
import { defaultProfile } from "../shared/schemas.js";
import { createXBot } from "./bot.js";
import type { XPost } from "./client.js";
import { createPgXbotStore } from "./store.js";
import { createPgTokenStore } from "./tokens.js";

const db: TestDb | undefined = await createTestDb();
afterAll(() => db?.drop());

const PARENT: XPost = { id: "100", text: "HBAR will outperform everything", authorId: "x-bob", referenced: [] };
const mention = (id: string, command: string): XPost => ({ id, text: `@livingtakes ${command}`, authorId: "x-e2e", referenced: [{ type: "replied_to", id: "100" }] });

describe.skipIf(!db)("xbot store (postgres)", () => {
  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id, x_user_id, hedera_account, autonomy_level) VALUES ('alice', 'x-alice', '0.0.1001', 'auto'), ('half', 'x-half', NULL, 'auto')");
  });

  it("withMention: a unique row, locked while processed; the second caller sees the final state", async () => {
    const store = createPgXbotStore(db!.pool);
    let runs = 0;
    const work = async () => {
      runs += 1;
      await new Promise((r) => setTimeout(r, 40));
      return { status: "processed" as const, userId: "alice", command: "in 50", parsed: { kind: "in", amountUsd: 50 } };
    };
    const results = await Promise.all([store.withMention("p1", work), store.withMention("p1", work), store.withMention("p1", work)]);
    expect(runs).toBe(1);
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(results.every((r) => r.record.status === "processed")).toBe(true);
    const { rows } = await db!.pool.query("SELECT status, user_id, command, parsed FROM mentions WHERE post_id = 'p1'");
    expect(rows).toEqual([{ status: "processed", user_id: "alice", command: "in 50", parsed: { kind: "in", amountUsd: 50 } }]);
    expect(await store.getMention("p1")).toMatchObject({ status: "processed", userId: "alice" });
  });

  it("withMention: a failing worker rolls back, leaving the mention to be retried", async () => {
    const store = createPgXbotStore(db!.pool);
    await expect(store.withMention("p2", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await store.getMention("p2")).toBeUndefined();
    const retry = await store.withMention("p2", async () => ({ status: "ignored" as const }));
    expect(retry.duplicate).toBe(false);
    expect((await store.withMention("p2", async () => ({ status: "processed" as const }))).duplicate).toBe(true);
  });

  it("withMention: user and take references that do not exist are not written (foreign keys)", async () => {
    const store = createPgXbotStore(db!.pool);
    await store.withMention("p3", async () => ({ status: "processed", userId: "nobody", takeId: makeTakeId("nope") }));
    const { rows } = await db!.pool.query("SELECT user_id, take_id FROM mentions WHERE post_id = 'p3'");
    expect(rows).toEqual([{ user_id: null, take_id: null }]);
  });

  it("cursors, bound users, reply claims and costs", async () => {
    const store = createPgXbotStore(db!.pool);
    expect(await store.getSinceId()).toBeUndefined();
    await store.setSinceId("123");
    await store.setSinceId("456");
    expect(await store.getSinceId()).toBe("456");
    expect(await store.getHcsCursor()).toBe(0);
    await store.setHcsCursor(9);
    expect(await store.getHcsCursor()).toBe(9);

    expect(await store.findBoundUser("x-alice")).toEqual({ userId: "alice", hederaAccount: "0.0.1001" });
    expect(await store.findBoundUser("x-half")).toBeUndefined(); // X bound, wallet not
    expect(await store.findBoundUser("x-nobody")).toBeUndefined();

    expect(await store.claimReply({ key: "mention:1", kind: "command", inReplyTo: "1" })).toBe(true);
    expect(await store.claimReply({ key: "mention:1", kind: "command", inReplyTo: "1" })).toBe(false);
    await store.completeReply("mention:1", { posted: true, dryRun: false, tweetId: "t1" });
    await store.releaseReply("mention:1"); // posted replies are never released
    expect(await store.claimReply({ key: "mention:1", kind: "command" })).toBe(false);
    expect(await store.claimReply({ key: "mention:2", kind: "command" })).toBe(true);
    await store.releaseReply("mention:2");
    expect(await store.claimReply({ key: "mention:2", kind: "command" })).toBe(true);
    const claims = await Promise.all(Array.from({ length: 4 }, () => store.claimReply({ key: "mention:3", kind: "command" })));
    expect(claims.filter(Boolean)).toHaveLength(1);

    await store.recordCost({ usd: 0.005, kind: "read", endpoint: "GET /2/users/:id/mentions" });
    await store.recordCost({ usd: 0.01, kind: "reply", endpoint: "POST /2/tweets", tweetId: "t1" });
    expect(await store.spentSince(Date.now() - 60_000)).toBeCloseTo(0.015, 6);
    expect(await store.spentSince(Date.now() + 60_000)).toBe(0);
    const { rows } = await db!.pool.query("SELECT kind, asset FROM spend_records");
    expect(rows).toEqual([{ kind: "data", asset: "X_API" }, { kind: "data", asset: "X_API" }]);
  });

  it("followUps: X takes' TAKE_OPENED / TRIM / EXIT / POSTMORTEM rows after the cursor, nothing else", async () => {
    const store = createPgXbotStore(db!.pool);
    const q = (sql: string, params: unknown[] = []) => db!.pool.query(sql, params);
    const xTake = makeTakeId("fu-x");
    const appTake = makeTakeId("fu-app");
    await q("INSERT INTO takes (id, user_id, source, source_post_id, text, network, amount_usd) VALUES ($1, 'alice', 'x', '700', 'x take', 'testnet', 10)", [xTake]);
    await q("INSERT INTO takes (id, user_id, source, text, network, amount_usd) VALUES ($1, 'alice', 'app', 'app take', 'testnet', 10)", [appTake]);
    const msg = (take: string, type: string, dry: boolean, body: object) =>
      q("INSERT INTO hcs_messages (topic, seq, type, take_id, hash, dry_run, envelope) VALUES ('0.0.9', $1, $2, $3, 'sha256:x', $4, $5::jsonb)", [Math.floor(Math.random() * 1e9), type, take, dry, JSON.stringify({ v: 1, type, takeId: take, ts: "2026-03-01T00:00:00.000Z", body })]);
    await msg(xTake, "THESIS", true, {});
    await msg(xTake, "TAKE_OPENED", true, { status: "open" });
    await msg(appTake, "TAKE_OPENED", true, {});
    await msg(xTake, "X_REPLY", true, {});
    await msg(xTake, "EXIT", false, { reason: "rule", source: "rule" });
    const events = await store.followUps(0, 10);
    expect(events.map((e) => [e.type, e.postId, e.userId, e.dryRun])).toEqual([
      ["TAKE_OPENED", "700", "alice", true],
      ["EXIT", "700", "alice", false],
    ]);
    expect(events[1]!.envelope?.body).toEqual({ reason: "rule", source: "rule" });
    expect(await store.followUps(events[0]!.id, 10)).toHaveLength(1);
    expect(await store.followUps(events[1]!.id, 10)).toHaveLength(0);
  });

  it("token store: persists the rotated pair; a new env pair replaces it", async () => {
    const seed = { accessToken: "env-a", refreshToken: "env-r" };
    const first = createPgTokenStore(db!.pool, seed);
    expect(await first.load()).toEqual(seed);
    await first.save({ accessToken: "rot-a", refreshToken: "rot-r", expiresAt: 5 });
    expect(await createPgTokenStore(db!.pool, seed).load()).toEqual({ accessToken: "rot-a", refreshToken: "rot-r", expiresAt: 5 });
    expect(await createPgTokenStore(db!.pool, { accessToken: "env-a2", refreshToken: "env-r2" }).load()).toEqual({ accessToken: "env-a2", refreshToken: "env-r2" });
  });
});

describe.skipIf(!db)("xbot end to end on postgres", () => {
  beforeAll(async () => {
    await db!.pool.query("INSERT INTO users (id, x_user_id, hedera_account, autonomy_level) VALUES ('e2e', 'x-e2e', '0.0.2002', 'auto') ON CONFLICT DO NOTHING");
  });

  function build() {
    const executor = createFakeExecutor();
    const repo = createPgTakeRepo(db!.pool);
    let compiles = 0;
    const service = createTakeService({
      repo,
      executor,
      events: createFakeGraphEvents(),
      hcs: createMockHcsPublisher(),
      network: "testnet",
      liveTx: false,
      compileThesis: async () => (compiles += 1, { ok: true, thesis: sampleThesis }),
      planBasket: async (input) => samplePlan(input),
      getProfile: async () => defaultProfile("e2e"),
      sanitize: (t) => t,
    });
    const sent: string[] = [];
    const bot = createXBot({
      store: createPgXbotStore(db!.pool),
      x: { getMentions: async () => ({ mentions: [], posts: new Map(), users: new Map() }), getPost: async () => PARENT, reply: async (r) => (sent.push(r.text), { id: "t" }), canPost: false },
      service,
      repo,
      catalog: getCatalog("testnet"),
      botUserId: "999",
      liveTx: false,
      postingEnabled: false,
    });
    return { bot, executor, compiles: () => compiles, sent };
  }

  it("a mention is processed once even when several workers receive it at the same time", async () => {
    // two bot instances (two "processes") over the same database; the pool is small, so keep the fan-out below it
    const a = build();
    const b = build();
    const m = mention("900", "in 50");
    const results = await Promise.all([a.bot.processMention(m), b.bot.processMention(m), a.bot.processMention(m)]);
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(a.compiles() + b.compiles()).toBe(1);
    expect(a.executor.executed.length + b.executor.executed.length).toBe(1);
    const id = makeTakeId(takeSeedForPost("900"));
    const { rows } = await db!.pool.query("SELECT id, user_id, source, source_post_id, status, amount_usd FROM takes WHERE source_post_id = '900'");
    expect(rows).toEqual([{ id, user_id: "e2e", source: "x", source_post_id: "900", status: "open", amount_usd: "50" }]);
    const mentions = await db!.pool.query("SELECT status, user_id, take_id, command FROM mentions WHERE post_id = '900'");
    expect(mentions.rows).toEqual([{ status: "processed", user_id: "e2e", take_id: id, command: "in 50" }]);
    const replies = await db!.pool.query("SELECT reply_key, posted, dry_run FROM xbot_replies WHERE mention_post_id = '900'");
    expect(replies.rows).toEqual([{ reply_key: "mention:900", posted: false, dry_run: true }]);
    expect(sampleThesis.direction).toBe("long");
  });

  it("a retry after the process died mid-way (take created, mention still `received`) resumes the same take", async () => {
    const a = build();
    const id = makeTakeId(takeSeedForPost("901"));
    // the previous attempt composed and executed the take, then crashed before the mention row was finalized
    await a.bot.processMention(mention("901", "in 50"));
    await db!.pool.query("UPDATE mentions SET status = 'received', take_id = NULL WHERE post_id = '901'");
    await db!.pool.query("DELETE FROM xbot_replies WHERE mention_post_id = '901'");
    const before = a.executor.executed.length;
    const again = await a.bot.processMention(mention("901", "in 50"));
    expect(again).toEqual({ duplicate: false, status: "processed" });
    expect(a.compiles()).toBe(1);
    expect(a.executor.executed.length).toBe(before); // the open take was found, not executed again
    const { rows } = await db!.pool.query("SELECT count(*)::int AS n FROM takes WHERE id = $1", [id]);
    expect(rows[0]).toEqual({ n: 1 });
  });

  it("the unique constraints are the backstop: a second take for a post cannot be inserted", async () => {
    const repo = createPgTakeRepo(db!.pool);
    await expect(
      repo.insertTake({ id: makeTakeId("another"), userId: "e2e", text: "dup", network: "testnet", amountUsd: 5, intake: { questions: [], clarifications: [], approval: "none" }, source: "x", postId: "900" }),
    ).rejects.toMatchObject({ code: "23505" });
    await expect(db!.pool.query("INSERT INTO mentions (post_id) VALUES ('900')")).rejects.toMatchObject({ code: "23505" });
  });
});
