// HcsPublisher (M6). Dry-run unless LIVE_TX=1: returns synthetic topic IDs and sequence numbers and only logs the envelope.
// Every message, dry-run or real, is recorded in hcs_messages when a database is supplied.
import { createHash } from "node:crypto";
import type { Db } from "../db/client.js";
import { hashJson } from "../lib/hash.js";
import { createLogger, type Logger } from "../lib/log.js";
import type { HcsPublisher, PublishResult } from "../shared/ports.js";
import { HcsEnvelopeSchema, type HcsEnvelope } from "../shared/schemas.js";
import { chunkCount, serializeEnvelope } from "./envelope.js";
import type { HcsTransport } from "./transport.js";

/** Synthetic sequence numbers start here so they are recognisable next to real ones. */
export const DRY_RUN_SEQ_BASE = 9_000_000;
/** Synthetic topic IDs live far above any real testnet or mainnet entity number. */
const DRY_RUN_TOPIC_BASE = 9_000_000_000;

export class HcsRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HcsRouteError";
  }
}

export interface HcsPublisherOptions {
  /** True only when the caller has LIVE_TX=1 (use `env.LIVE_TX`). Without a transport this is ignored. */
  live: boolean;
  /** Required when live. Build it with createSdkTransport(createHederaClient(env)). */
  transport?: HcsTransport;
  /** Agent topic for envelopes without a takeId (HCS_AGENT_TOPIC_ID). */
  agentTopicId?: string;
  db?: Db;
  logger?: Logger;
  now?: () => Date;
}

/** Deterministic fake topic ID for a take, e.g. 0.0.9123456789. */
export function syntheticTopicId(seed: string): string {
  const n = parseInt(createHash("sha256").update(seed).digest("hex").slice(0, 8), 16) % 1_000_000_000;
  return `0.0.${DRY_RUN_TOPIC_BASE + n}`;
}

export function createHcsPublisher(options: HcsPublisherOptions): HcsPublisher {
  const logger = options.logger ?? createLogger("hcs");
  const live = options.live && options.transport !== undefined;
  if (options.live && !options.transport) {
    throw new Error("createHcsPublisher: live mode needs a transport (createSdkTransport)");
  }
  const topics = new Map<string, string>();
  const dryRunSeq = new Map<string, number>();

  async function topicForTake(takeId: string): Promise<string | undefined> {
    const known = topics.get(takeId);
    if (known) return known;
    if (!options.db) return undefined;
    const { rows } = await options.db.query<{ hcs_topic: string | null }>("SELECT hcs_topic FROM takes WHERE id = $1", [takeId]);
    const topic = rows[0]?.hcs_topic ?? undefined;
    if (topic) topics.set(takeId, topic);
    return topic;
  }

  async function record(topic: string, seq: number, envelope: HcsEnvelope, dryRun: boolean): Promise<void> {
    if (!options.db) return;
    await options.db.query(
      `INSERT INTO hcs_messages (topic, seq, type, take_id, hash, dry_run, envelope)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (topic, seq) WHERE NOT dry_run DO NOTHING`,
      [topic, seq, envelope.type, envelope.takeId ?? null, hashJson(envelope), dryRun, JSON.stringify(envelope)],
    );
  }

  return {
    async createTakeTopic(takeId) {
      const existing = await topicForTake(takeId);
      if (existing) return { topicId: existing, dryRun: !live };
      let topicId: string;
      if (live) {
        const created = await options.transport!.createTopic(`Living Takes take ${takeId.slice(0, 12)}`);
        topicId = created.topicId;
        logger.info("hcs take topic created", { takeId, topicId, txId: created.txId });
      } else {
        topicId = syntheticTopicId(takeId);
        logger.info("hcs dry-run: take topic not created", { takeId, topicId });
      }
      topics.set(takeId, topicId);
      if (options.db) await options.db.query("UPDATE takes SET hcs_topic = $2, updated_at = now() WHERE id = $1", [takeId, topicId]);
      return { topicId, dryRun: !live };
    },

    async publish(envelope, opts = {}): Promise<PublishResult> {
      const valid = HcsEnvelopeSchema.parse(envelope);
      const message = serializeEnvelope(valid);
      let topicId = opts.topicId;
      if (!topicId && valid.takeId) {
        topicId = await topicForTake(valid.takeId);
        if (!topicId) throw new HcsRouteError(`no HCS topic known for take ${valid.takeId}; call createTakeTopic first`);
      }
      topicId ??= options.agentTopicId ?? (live ? undefined : syntheticTopicId("agent"));
      if (!topicId) throw new HcsRouteError("no agent topic: set HCS_AGENT_TOPIC_ID or run npm run setup:hcs");

      if (!live) {
        const seq = DRY_RUN_SEQ_BASE + (dryRunSeq.get(topicId) ?? 0) + 1;
        dryRunSeq.set(topicId, seq - DRY_RUN_SEQ_BASE);
        logger.info("hcs dry-run: message not sent", { topicId, seq, type: valid.type, bytes: Buffer.byteLength(message), envelope: valid });
        await record(topicId, seq, valid, true);
        return { topicId, seq, dryRun: true };
      }

      const sent = await options.transport!.submit(topicId, message);
      logger.info("hcs message sent", { topicId, seq: sent.seq, type: valid.type, chunks: sent.chunks || chunkCount(message), txId: sent.txId });
      await record(topicId, sent.seq, valid, false);
      return { topicId, seq: sent.seq, dryRun: false };
    },
  };
}
