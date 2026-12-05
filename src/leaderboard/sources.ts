// Timeline sources for the leaderboard (N11): the mirror node (what anyone can verify) and the local hcs_messages index (dry-run and dev).
import type { Queryable } from "../db/client.js";
import { parseEnvelope } from "../hcs/envelope.js";
import { readTopicTimeline, type TimelineEntry } from "../hcs/reader.js";
import type { MirrorClient } from "../lib/mirror.js";
import { HcsEnvelopeSchema, type Network } from "../shared/schemas.js";
import type { TakeOrigin, TimelineData, TimelineMessage, TimelineSource, TxStatus } from "./types.js";

const TOPIC_ID = /^0\.0\.\d+$/;

/** In-memory source (tests, fixtures). */
export function createMemoryTimelineSource(data: TimelineData): TimelineSource {
  return { kind: "local", load: async () => data };
}

export interface LocalSourceOptions {
  network: Network;
  /** Include messages that were never sent (dry-run). Default true: that is what the local index is for. */
  includeDryRun?: boolean;
}

/** The local hcs_messages index joined with the takes and users tables for attribution. */
export function createLocalTimelineSource(db: Queryable, options: LocalSourceOptions): TimelineSource {
  return {
    kind: "local",
    async load(): Promise<TimelineData> {
      const includeDryRun = options.includeDryRun ?? true;
      const rows = await db.query<{ topic: string; seq: string | number; hash: string; dry_run: boolean; envelope: unknown }>(
        `SELECT m.topic, m.seq, m.hash, m.dry_run, m.envelope
           FROM hcs_messages m LEFT JOIN takes t ON t.id = m.take_id
          WHERE m.envelope IS NOT NULL AND (t.network = $1 OR (m.take_id IS NULL AND m.type = 'SKEPTIC_REVIEW')) AND ($2::boolean OR NOT m.dry_run)
          ORDER BY m.id`,
        [options.network, includeDryRun],
      );
      const messages: TimelineMessage[] = [];
      for (const row of rows.rows) {
        const parsed = HcsEnvelopeSchema.safeParse(row.envelope);
        if (!parsed.success) continue;
        messages.push({ topicId: row.topic, seq: Number(row.seq), envelope: parsed.data, dryRun: row.dry_run, hash: row.hash });
      }

      const takeRows = await db.query<{ id: string; user_id: string; source_post_id: string | null; x_user_id: string | null }>(
        `SELECT t.id, t.user_id, t.source_post_id, u.x_user_id FROM takes t LEFT JOIN users u ON u.id = t.user_id WHERE t.network = $1`,
        [options.network],
      );
      const origins: Record<string, TakeOrigin> = {};
      for (const t of takeRows.rows) {
        origins[t.id] = { userId: t.user_id, ...(t.source_post_id ? { postId: t.source_post_id } : {}), ...(t.x_user_id ? { xUserId: t.x_user_id } : {}) };
      }

      const ids = Object.keys(origins);
      const objects: Record<string, Record<string, unknown[]>> = {};
      if (ids.length > 0) {
        const theses = await db.query<{ take_id: string; json: unknown }>("SELECT take_id, json FROM theses WHERE take_id = ANY($1::text[])", [ids]);
        for (const r of theses.rows) (objects[r.take_id] ??= { thesis: [] })["thesis"]!.push(r.json);
      }
      return { messages, origins, objects };
    },
  };
}

export interface MirrorSourceOptions {
  mirror: MirrorClient;
  /** Topics to read: the agent topic first, plus any take or Skeptic topics known up front. */
  topics: readonly string[];
  /** Also read take topics referenced from message bodies and refs (topic / topicId / hcsTopic keys). Default true. */
  discover?: boolean;
  /** Topics whose read errors are fatal; an error on any other topic (discovered, or a stale local one) skips that topic. Default: all of `topics`. */
  required?: readonly string[];
  maxTopics?: number;
  /** X post id -> handle, for attributing takes read from the public timeline. */
  handles?: Record<string, string>;
  /** Cross-check every transaction id in LEG_EXECUTED / TRIM / EXIT against the mirror node. */
  verifyTxs?: boolean;
  maxTxChecks?: number;
  /** Test seam; default readTopicTimeline over `mirror`. */
  readTimeline?: (topicId: string) => Promise<TimelineEntry[]>;
}

function referencedTopics(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || value === null || typeof value !== "object") return out;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && /^(topic|topicId|hcsTopic|takeTopic)$/.test(key) && TOPIC_ID.test(v)) out.push(v);
    else if (typeof v === "object") referencedTopics(v, depth + 1, out);
  }
  return out;
}

/** Transaction status per id: the transaction (all its records) must be on the mirror node and SUCCESS. */
export async function crossCheckTxs(mirror: MirrorClient, txIds: readonly string[], limit = 500): Promise<Record<string, TxStatus>> {
  const out: Record<string, TxStatus> = {};
  for (const id of [...new Set(txIds)].sort().slice(0, limit)) {
    try {
      const records = await mirror.getTransaction(id);
      out[id] = records.length === 0 ? "missing" : records.every((r) => r.result === "SUCCESS") ? "ok" : "failed";
    } catch (err) {
      out[id] = /404|not found/i.test(String(err)) ? "missing" : "unavailable";
    }
  }
  return out;
}

export function createMirrorTimelineSource(options: MirrorSourceOptions): TimelineSource {
  const read = options.readTimeline ?? ((topicId: string) => readTopicTimeline(options.mirror, topicId));
  return {
    kind: "mirror",
    async load(): Promise<TimelineData> {
      const queue = [...options.topics];
      const seen = new Set<string>();
      const messages: TimelineMessage[] = [];
      const max = options.maxTopics ?? 200;
      while (queue.length > 0 && seen.size < max) {
        const topicId = queue.shift()!;
        if (seen.has(topicId)) continue;
        seen.add(topicId);
        let entries: TimelineEntry[];
        try {
          entries = await read(topicId);
        } catch (err) {
          if ((options.required ?? options.topics).includes(topicId)) throw err;
          continue;
        }
        for (const entry of entries) {
          const envelope = entry.envelope ?? parseEnvelope(entry.text);
          if (!envelope) continue;
          messages.push({ topicId: entry.topicId, seq: entry.seq, envelope, dryRun: false, consensusTimestamp: entry.consensusTimestamp });
          if (options.discover !== false) for (const t of referencedTopics({ refs: envelope.refs, body: envelope.body })) if (!seen.has(t)) queue.push(t);
        }
      }
      const txIds: string[] = [];
      if (options.verifyTxs) {
        for (const m of messages) {
          const body = m.envelope.body as Record<string, unknown>;
          if (typeof body.txId === "string") txIds.push(body.txId);
          if (Array.isArray(body.txIds)) for (const t of body.txIds) if (typeof t === "string") txIds.push(t);
        }
      }
      return {
        messages,
        ...(options.handles ? { handles: options.handles } : {}),
        ...(options.verifyTxs ? { txStatus: await crossCheckTxs(options.mirror, txIds, options.maxTxChecks) } : {}),
      };
    },
  };
}
