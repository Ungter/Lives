// Verifies createSdkTransport builds the right transactions. The SDK is mocked: nothing is sent.
import { describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  create: [] as string[],
  submit: [] as string[],
  maxChunks: 0,
  executed: 0,
}));

vi.mock("@hiero-ledger/sdk", () => {
  const receipt = (extra: object) => ({ getReceipt: async () => extra, transactionId: { toString: () => "0.0.1@9.9" } });
  class TopicCreateTransaction {
    setTopicMemo(m: string) { calls.create.push(`memo:${m}`); return this; }
    setSubmitKey(k: unknown) { calls.create.push(`submitKey:${String(k)}`); return this; }
    setAdminKey(k: unknown) { calls.create.push(`adminKey:${String(k)}`); return this; }
    async execute() { calls.executed++; return receipt({ topicId: { toString: () => "0.0.777" } }); }
  }
  class TopicMessageSubmitTransaction {
    setTopicId(t: string) { calls.submit.push(`topic:${t}`); return this; }
    setMessage(m: string) { calls.submit.push(`message:${m.length}`); return this; }
    setMaxChunks(n: number) { calls.maxChunks = n; return this; }
    async executeAll() {
      calls.executed++;
      return [receipt({ topicSequenceNumber: { toString: () => "11" } }), receipt({ topicSequenceNumber: { toString: () => "12" } })];
    }
  }
  return { TopicCreateTransaction, TopicMessageSubmitTransaction };
});

import { createSdkTransport } from "./transport.js";

describe("createSdkTransport (mocked SDK)", () => {
  const ctx = { client: {} as never, privateKey: { publicKey: "PUB" } as never };

  it("creates a topic with the operator key as submit and admin key", async () => {
    const result = await createSdkTransport(ctx).createTopic("memo");
    expect(result).toEqual({ topicId: "0.0.777", txId: "0.0.1@9.9" });
    expect(calls.create).toEqual(["memo:memo", "submitKey:PUB", "adminKey:PUB"]);
  });

  it("submits via executeAll and reports the last chunk's sequence number", async () => {
    const result = await createSdkTransport(ctx).submit("0.0.5", "x".repeat(1500));
    expect(result).toEqual({ seq: 12, txId: "0.0.1@9.9", chunks: 2 });
    expect(calls.submit).toEqual(["topic:0.0.5", "message:1500"]);
    expect(calls.maxChunks).toBe(20);
  });
});
