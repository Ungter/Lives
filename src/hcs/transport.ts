// The only code that sends HCS transactions. Everything above it (publisher.ts) is dry-run unless LIVE_TX=1.
import { TopicCreateTransaction, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import type { OperatorContext } from "../lib/hedera.js";
import { HCS_MAX_CHUNKS } from "./envelope.js";

export interface HcsTransport {
  createTopic(memo: string): Promise<{ topicId: string; txId: string }>;
  /** Submits one message (the SDK chunks above 1,024 bytes); `seq` is the sequence number of the last chunk. */
  submit(topicId: string, message: string): Promise<{ seq: number; txId: string; chunks: number }>;
}

/** HcsTransport over @hiero-ledger/sdk. The topic submitKey (and adminKey) is the operator key, so only the agent can write. */
export function createSdkTransport(ctx: Pick<OperatorContext, "client" | "privateKey">): HcsTransport {
  const { client, privateKey } = ctx;
  return {
    async createTopic(memo) {
      const response = await new TopicCreateTransaction()
        .setTopicMemo(memo)
        .setSubmitKey(privateKey.publicKey)
        .setAdminKey(privateKey.publicKey)
        .execute(client);
      const receipt = await response.getReceipt(client);
      if (!receipt.topicId) throw new Error("topic creation returned no topic ID");
      return { topicId: receipt.topicId.toString(), txId: response.transactionId.toString() };
    },
    async submit(topicId, message) {
      const responses = await new TopicMessageSubmitTransaction()
        .setTopicId(topicId)
        .setMessage(message)
        .setMaxChunks(HCS_MAX_CHUNKS)
        .executeAll(client);
      const receipts = await Promise.all(responses.map((r) => r.getReceipt(client)));
      const last = receipts[receipts.length - 1];
      if (!last?.topicSequenceNumber) throw new Error("topic submit returned no sequence number");
      return { seq: Number(last.topicSequenceNumber.toString()), txId: responses[0]!.transactionId.toString(), chunks: responses.length };
    },
  };
}
