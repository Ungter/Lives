import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../db/testing.js";
import { hashJson } from "../lib/hash.js";
import type { MirrorTopicMessage } from "../lib/mirror.js";
import { HcsEnvelopeSchema, HcsMessageTypeSchema } from "../shared/schemas.js";
import {
  EnvelopeTooLargeError,
  HCS_MAX_MESSAGE_BYTES,
  buildEnvelope,
  chunkCount,
  envelopeHash,
  parseEnvelope,
  serializeEnvelope,
  verifyHashes,
} from "./envelope.js";
import { parseEnv } from "../config/env.js";
import { createHcsPublisherFromEnv } from "./index.js";
import { createMockHcsPublisher } from "./mock.js";
import { DRY_RUN_SEQ_BASE, HcsRouteError, createHcsPublisher, syntheticTopicId } from "./publisher.js";
import { entriesForTake, reassemble } from "./reader.js";
import type { HcsTransport } from "./transport.js";

const TAKE = `0x${"ab".repeat(32)}`;
const TS = "2026-12-04T03:16:36.359Z";
const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } };

describe("envelope", () => {
  it("builds a valid v1 envelope with hashes from objects", () => {
    const thesis = { direction: "long", assumptions: ["a"] };
    const env = buildEnvelope({
      type: "THESIS",
      takeId: TAKE,
      ts: TS,
      refs: { post: "x:123", txs: ["0.0.1@1.2"], vault: "0x" + "00".repeat(20) },
      hashOf: { thesis },
      body: { summary: "HBAR up" },
    });
    expect(HcsEnvelopeSchema.parse(env)).toEqual(env);
    expect(env.v).toBe(1);
    expect(env.hashes?.thesis).toBe(hashJson(thesis));
    expect(env.ts).toBe(TS);
    expect(verifyHashes(env, { thesis })).toEqual({ ok: true, mismatched: [] });
    expect(verifyHashes(env, { thesis: { direction: "short" } })).toEqual({ ok: false, mismatched: ["thesis"] });
  });

  it("rejects duplicate hash names and unknown types", () => {
    expect(() => buildEnvelope({ type: "PLAN", hashes: { plan: hashJson(1) }, hashOf: { plan: 1 } })).toThrow(/both/);
    expect(() => buildEnvelope({ type: "NOPE" as never })).toThrow();
    expect(() => buildEnvelope({ type: "PLAN", hashes: { plan: "sha256:xyz" as never } })).toThrow();
  });

  it("supports every section 6.12 message type", () => {
    expect(HcsMessageTypeSchema.options).toEqual([
      "IDENTITY", "POLICY_SET", "TOOL_AUDIT", "TAKE_OPENED", "THESIS", "PLAN", "LEG_EXECUTED", "FLASH_EXECUTED", "RULE_DEPLOYED", "EVIDENCE",
      "CONVICTION", "TRIM", "EXIT", "POSTMORTEM", "MEMORY_DIFF", "X402_PAYMENT", "BRIDGE_OUT", "BRIDGE_IN", "POLY_ORDER",
      "POLY_CANCEL", "POLY_FILL", "POLY_REDEEM",
      "SKEPTIC_REVIEW", "APPROVAL_REQUESTED", "APPROVAL_RESOLVED", "REPUTATION", "SKILL_SAVED", "SCHEDULE_ARMED", "X_REPLY",
    ]);
    for (const type of HcsMessageTypeSchema.options) expect(buildEnvelope({ type, ts: TS }).type).toBe(type);
  });

  it("serializes to canonical JSON and round-trips", () => {
    const env = buildEnvelope({ type: "EXIT", takeId: TAKE, ts: TS, body: { source: "rule", reason: "priceCross" } });
    const text = serializeEnvelope(env);
    expect(text).toBe(
      `{"body":{"reason":"priceCross","source":"rule"},"takeId":"${TAKE}","ts":"${TS}","type":"EXIT","v":1}`,
    );
    expect(parseEnvelope(text)).toEqual(env);
    expect(envelopeHash(env)).toBe(hashJson(env));
    expect(parseEnvelope("not json")).toBeUndefined();
    expect(parseEnvelope('{"v":2}')).toBeUndefined();
  });

  it("round-trips arbitrary JSON bodies (property)", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue(), { maxKeys: 5 }), (body) => {
        const env = buildEnvelope({ type: "EVIDENCE", ts: TS, body: body as never });
        expect(parseEnvelope(serializeEnvelope(env))).toEqual(HcsEnvelopeSchema.parse(JSON.parse(JSON.stringify(env))));
      }),
    );
  });

  it("counts chunks and rejects oversized messages", () => {
    expect(chunkCount("x".repeat(1024))).toBe(1);
    expect(chunkCount("x".repeat(1025))).toBe(2);
    const big = buildEnvelope({ type: "EVIDENCE", ts: TS, body: { blob: "x".repeat(HCS_MAX_MESSAGE_BYTES) } });
    expect(() => serializeEnvelope(big)).toThrow(EnvelopeTooLargeError);
  });
});

describe("publisher dry-run (default)", () => {
  it("returns synthetic ids and sends nothing", async () => {
    const transport: HcsTransport = { createTopic: vi.fn(), submit: vi.fn() };
    const publisher = createHcsPublisher({ live: false, transport, agentTopicId: "0.0.11722570", logger: silent });
    const { topicId, dryRun } = await publisher.createTakeTopic(TAKE);
    expect(dryRun).toBe(true);
    expect(topicId).toBe(syntheticTopicId(TAKE));
    expect(Number(topicId.split(".")[2])).toBeGreaterThan(9_000_000_000);

    const takeMsg = await publisher.publish(buildEnvelope({ type: "TAKE_OPENED", takeId: TAKE }));
    expect(takeMsg).toEqual({ topicId, seq: DRY_RUN_SEQ_BASE + 1, dryRun: true });
    const second = await publisher.publish(buildEnvelope({ type: "THESIS", takeId: TAKE }));
    expect(second.seq).toBe(DRY_RUN_SEQ_BASE + 2);
    const agentMsg = await publisher.publish(buildEnvelope({ type: "POLICY_SET", body: { hash: "x" } }));
    expect(agentMsg).toMatchObject({ topicId: "0.0.11722570", dryRun: true });
    expect(transport.createTopic).not.toHaveBeenCalled();
    expect(transport.submit).not.toHaveBeenCalled();
  });

  it("picks the agent topic of the publisher's network (never the testnet topic on mainnet)", async () => {
    const env = parseEnv({ HCS_AGENT_TOPIC_ID: "0.0.11722570", HCS_AGENT_TOPIC_ID_MAINNET: "0.0.9001" });
    const identity = buildEnvelope({ type: "IDENTITY", ts: TS });
    expect((await createHcsPublisherFromEnv(env, { network: "testnet", logger: silent }).publish(identity)).topicId).toBe("0.0.11722570");
    expect((await createHcsPublisherFromEnv(env, { network: "mainnet", logger: silent }).publish(identity)).topicId).toBe("0.0.9001");
    const testnetOnly = parseEnv({ HCS_AGENT_TOPIC_ID: "0.0.11722570" });
    const { topicId } = await createHcsPublisherFromEnv(testnetOnly, { network: "mainnet", logger: silent }).publish(identity);
    expect(topicId).not.toBe("0.0.11722570");
    expect(topicId).toBe(syntheticTopicId("agent"));
  });

  it("logs the envelope", async () => {
    const info = vi.fn();
    const publisher = createHcsPublisher({ live: false, logger: { ...silent, info } });
    await publisher.publish(buildEnvelope({ type: "IDENTITY", ts: TS }));
    expect(info).toHaveBeenCalledWith("hcs dry-run: message not sent", expect.objectContaining({ envelope: expect.objectContaining({ type: "IDENTITY" }) }));
  });

  it("routes by takeId and fails clearly for an unknown take topic", async () => {
    const publisher = createHcsPublisher({ live: false, logger: silent });
    await expect(publisher.publish(buildEnvelope({ type: "THESIS", takeId: TAKE }))).rejects.toBeInstanceOf(HcsRouteError);
    await expect(publisher.publish(buildEnvelope({ type: "THESIS", takeId: TAKE }), { topicId: "0.0.5" })).resolves.toMatchObject({ topicId: "0.0.5" });
  });

  it("refuses live mode without a transport", () => {
    expect(() => createHcsPublisher({ live: true })).toThrow(/transport/);
  });
});

describe("publisher live (mock transport)", () => {
  function setup() {
    let seq = 40;
    const transport: HcsTransport = {
      createTopic: vi.fn(async () => ({ topicId: "0.0.555", txId: "0.0.1@1.1" })),
      submit: vi.fn(async () => ({ seq: ++seq, txId: "0.0.1@2.2", chunks: 1 })),
    };
    return { transport, publisher: createHcsPublisher({ live: true, transport, agentTopicId: "0.0.11722570", logger: silent }) };
  }

  it("creates a take topic once and submits canonical JSON to it", async () => {
    const { transport, publisher } = setup();
    expect(await publisher.createTakeTopic(TAKE)).toEqual({ topicId: "0.0.555", dryRun: false });
    expect(await publisher.createTakeTopic(TAKE)).toEqual({ topicId: "0.0.555", dryRun: false });
    expect(transport.createTopic).toHaveBeenCalledTimes(1);

    const env = buildEnvelope({ type: "PLAN", takeId: TAKE, ts: TS, hashOf: { plan: { steps: [] } } });
    const result = await publisher.publish(env);
    expect(result).toEqual({ topicId: "0.0.555", seq: 41, dryRun: false });
    expect(transport.submit).toHaveBeenCalledWith("0.0.555", serializeEnvelope(env));
  });

  it("sends agent-level envelopes to the agent topic", async () => {
    const { transport, publisher } = setup();
    await publisher.publish(buildEnvelope({ type: "MEMORY_DIFF", body: { hash: "h" } }));
    expect(transport.submit).toHaveBeenCalledWith("0.0.11722570", expect.any(String));
  });

  it("propagates transport failures", async () => {
    const { transport, publisher } = setup();
    vi.mocked(transport.submit).mockRejectedValueOnce(new Error("INSUFFICIENT_PAYER_BALANCE"));
    await expect(publisher.publish(buildEnvelope({ type: "IDENTITY" }))).rejects.toThrow("INSUFFICIENT_PAYER_BALANCE");
  });
});

describe("reader", () => {
  const msg = (seq: number, text: string, chunk?: MirrorTopicMessage["chunk"]): MirrorTopicMessage => ({
    topicId: "0.0.1",
    sequenceNumber: seq,
    consensusTimestamp: `${seq}.0`,
    text,
    chunk,
  });

  it("reassembles chunked messages and parses envelopes", () => {
    const env = buildEnvelope({ type: "EVIDENCE", takeId: TAKE, ts: TS, body: { summary: "é".repeat(10) } });
    const text = serializeEnvelope(env);
    const cut = Math.floor(text.length / 2);
    const entries = reassemble([
      msg(1, text, { number: 1, total: 1, initialTxId: "0.0.9@1.1" }),
      msg(2, text.slice(0, cut), { number: 1, total: 2, initialTxId: "0.0.9@2.2" }),
      msg(3, "garbage"),
      msg(4, text.slice(cut), { number: 2, total: 2, initialTxId: "0.0.9@2.2" }),
      msg(5, "dangling", { number: 1, total: 2, initialTxId: "0.0.9@3.3" }),
    ]);
    expect(entries.map((e) => e.seq)).toEqual([1, 3, 4]);
    expect(entries[0]?.envelope).toEqual(env);
    expect(entries[2]?.envelope).toEqual(env);
    expect(entries[1]?.envelope).toBeUndefined();
    expect(entriesForTake(entries, TAKE)).toHaveLength(2);
  });
});

describe("mock publisher", () => {
  it("records envelopes by topic", async () => {
    const mock = createMockHcsPublisher();
    const { topicId } = await mock.createTakeTopic(TAKE);
    await mock.publish(buildEnvelope({ type: "TAKE_OPENED", takeId: TAKE }));
    await mock.publish(buildEnvelope({ type: "IDENTITY" }));
    expect(mock.published.map((p) => p.topicId)).toEqual([topicId, "0.0.9000000001"]);
    expect(mock.ofType("TAKE_OPENED")).toHaveLength(1);
  });
});

const db = await createTestDb();
afterAll(() => db?.drop());

describe.skipIf(!db)("publisher database recording", () => {
  it("records dry-run and live messages in hcs_messages and stores the take topic", async () => {
    await db!.pool.query("INSERT INTO users (id) VALUES ('u')");
    await db!.pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd) VALUES ($1, 'u', 't', 'testnet', 5)", [TAKE]);

    const dry = createHcsPublisher({ live: false, db: db!.pool, logger: silent });
    const { topicId } = await dry.createTakeTopic(TAKE);
    const env = buildEnvelope({ type: "TAKE_OPENED", takeId: TAKE, ts: TS });
    await dry.publish(env);
    await dry.publish(env);
    const stored = await db!.pool.query<{ hcs_topic: string }>("SELECT hcs_topic FROM takes WHERE id = $1", [TAKE]);
    expect(stored.rows[0]?.hcs_topic).toBe(topicId);

    const transport: HcsTransport = {
      createTopic: vi.fn(),
      submit: vi.fn(async () => ({ seq: 7, txId: "0.0.1@1.1", chunks: 1 })),
    };
    const live = createHcsPublisher({ live: true, transport, db: db!.pool, logger: silent });
    // topic comes from the database, not the publisher's memory
    const liveResult = await live.publish(env);
    expect(liveResult.topicId).toBe(topicId);
    await live.publish(env); // same (topic, seq) from the mock transport: must not violate the unique index

    const { rows } = await db!.pool.query<{ seq: string; dry_run: boolean; hash: string; type: string }>(
      "SELECT seq, dry_run, hash, type FROM hcs_messages WHERE take_id = $1 ORDER BY id",
      [TAKE],
    );
    expect(rows.map((r) => [Number(r.seq), r.dry_run])).toEqual([
      [DRY_RUN_SEQ_BASE + 1, true],
      [DRY_RUN_SEQ_BASE + 2, true],
      [7, false],
    ]);
    expect(rows[0]?.hash).toBe(envelopeHash(env));
    expect(rows[0]?.type).toBe("TAKE_OPENED");
  });
});
