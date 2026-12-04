// In-memory HcsPublisher for other lanes' tests: records every envelope, sends nothing.
import { createHash } from "node:crypto";
import type { HcsPublisher } from "../shared/ports.js";
import { HcsEnvelopeSchema, type HcsEnvelope } from "../shared/schemas.js";

export interface MockHcsPublisher extends HcsPublisher {
  readonly published: { topicId: string; seq: number; envelope: HcsEnvelope }[];
  readonly topics: Map<string, string>;
  /** Envelopes of one type, in publish order. */
  ofType(type: HcsEnvelope["type"]): HcsEnvelope[];
}

export function createMockHcsPublisher(agentTopicId = "0.0.9000000001"): MockHcsPublisher {
  const published: MockHcsPublisher["published"] = [];
  const topics = new Map<string, string>();
  const seqs = new Map<string, number>();
  return {
    published,
    topics,
    ofType: (type) => published.filter((p) => p.envelope.type === type).map((p) => p.envelope),
    async createTakeTopic(takeId) {
      const topicId = topics.get(takeId) ?? `0.0.${9_100_000_000 + (parseInt(createHash("sha256").update(takeId).digest("hex").slice(0, 6), 16) % 1_000_000)}`;
      topics.set(takeId, topicId);
      return { topicId, dryRun: true };
    },
    async publish(envelope, options) {
      const valid = HcsEnvelopeSchema.parse(envelope);
      const topicId = options?.topicId ?? (valid.takeId ? topics.get(valid.takeId) : undefined) ?? agentTopicId;
      const seq = (seqs.get(topicId) ?? 0) + 1;
      seqs.set(topicId, seq);
      published.push({ topicId, seq, envelope: valid });
      return { topicId, seq, dryRun: true };
    },
  };
}
