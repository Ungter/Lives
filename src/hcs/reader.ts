// Reads a topic timeline from the mirror node: reassembles chunked messages and parses envelopes (public verifiability, 6.12).
import type { MirrorClient, MirrorTopicMessage } from "../lib/mirror.js";
import type { HcsEnvelope } from "../shared/schemas.js";
import { parseEnvelope } from "./envelope.js";

export interface TimelineEntry {
  topicId: string;
  /** Sequence number of the last chunk. */
  seq: number;
  consensusTimestamp: string;
  text: string;
  /** Undefined when the message is not a valid v1 envelope (foreign or malformed). */
  envelope?: HcsEnvelope;
}

/** Joins chunk entries (same initial transaction) into whole messages; single-chunk messages pass through. */
export function reassemble(messages: readonly MirrorTopicMessage[]): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  const pending = new Map<string, MirrorTopicMessage[]>();
  for (const m of messages) {
    const chunk = m.chunk;
    if (!chunk || chunk.total <= 1 || !chunk.initialTxId) {
      out.push(toEntry([m]));
      continue;
    }
    const parts = pending.get(chunk.initialTxId) ?? [];
    parts.push(m);
    pending.set(chunk.initialTxId, parts);
    if (parts.length === chunk.total) {
      pending.delete(chunk.initialTxId);
      out.push(toEntry([...parts].sort((a, b) => (a.chunk?.number ?? 0) - (b.chunk?.number ?? 0))));
    }
  }
  return out;
}

function toEntry(parts: MirrorTopicMessage[]): TimelineEntry {
  const last = parts[parts.length - 1]!;
  const text = parts.length === 1 ? last.text : Buffer.concat(parts.map((p) => Buffer.from(p.text, "utf8"))).toString("utf8");
  return {
    topicId: last.topicId,
    seq: last.sequenceNumber,
    consensusTimestamp: last.consensusTimestamp,
    text,
    envelope: parseEnvelope(text),
  };
}

export interface TimelineOptions {
  /** Only messages after this sequence number. */
  sinceSeq?: number;
  limit?: number;
  maxPages?: number;
}

/** Whole timeline of a topic in sequence order. Incomplete trailing chunk groups are omitted. */
export async function readTopicTimeline(mirror: MirrorClient, topicId: string, options: TimelineOptions = {}): Promise<TimelineEntry[]> {
  const raw = await mirror.getTopicMessages(topicId, {
    sequenceNumberGt: options.sinceSeq,
    limit: options.limit ?? 100,
    maxPages: options.maxPages ?? 20,
    order: "asc",
  });
  return reassemble(raw);
}

/** Entries whose envelope belongs to a take (filter for the agent topic, where several takes may log). */
export function entriesForTake(entries: readonly TimelineEntry[], takeId: string): TimelineEntry[] {
  return entries.filter((e) => e.envelope?.takeId === takeId);
}
