import { afterAll, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createManualClock } from "../lib/clock.js";
import type { MirrorClient, MirrorContractLog, MirrorTopicMessage } from "../lib/mirror.js";
import { createMirrorPoller, cursorKey, nanosToTimestamp, timestampNanos } from "./mirror-poller.js";

const db = await createTestDb();

describe("timestamps", () => {
  it("round trips seconds.nanos", () => {
    expect(timestampNanos("1700000000.5")).toBe(1_700_000_000_500_000_000n);
    expect(nanosToTimestamp(1_700_000_000_000_000_007n)).toBe("1700000000.000000007");
    expect(timestampNanos(nanosToTimestamp(123456789123456789n))).toBe(123456789123456789n);
  });
});

function fakeMirror() {
  const logs: MirrorContractLog[] = [];
  const messages: MirrorTopicMessage[] = [];
  let hbar = 100;
  const tokens = new Map<string, bigint>();
  const calls: { fromTimestamp?: string; sequenceNumberGt?: number }[] = [];
  const mirror = {
    baseUrl: "fake",
    async getContractLogs(_id: string, o?: { fromTimestamp?: string }) {
      calls.push({ fromTimestamp: o?.fromTimestamp });
      // exclusive lower bound like the real endpoint
      return logs.filter((l) => !o?.fromTimestamp || timestampNanos(l.timestamp) > timestampNanos(o.fromTimestamp));
    },
    async getTopicMessages(_id: string, o?: { sequenceNumberGt?: number; order?: string; limit?: number }) {
      calls.push({ sequenceNumberGt: o?.sequenceNumberGt });
      const all = o?.order === "desc" ? [...messages].reverse() : messages;
      return all.filter((m) => m.sequenceNumber > (o?.sequenceNumberGt ?? 0)).slice(0, o?.limit ?? 100);
    },
    async getAccount() {
      return { account: "0.0.1", balance: { balance: hbar } };
    },
    async getTokenBalance(_a: string, t: string) {
      return tokens.get(t) ?? 0n;
    },
  } as unknown as MirrorClient;
  const log = (ts: string): MirrorContractLog => ({ address: "0x", contract_id: "0.0.5", data: "0x", index: 0, topics: [], timestamp: ts, transaction_hash: `0x${ts}` });
  const msg = (seq: number): MirrorTopicMessage => ({ topicId: "0.0.7", sequenceNumber: seq, consensusTimestamp: `1.${seq}`, text: "x" });
  return { mirror, logs, messages, calls, log, msg, setHbar: (n: number) => void (hbar = n), tokens };
}

describe.skipIf(!db)("createMirrorPoller (postgres)", () => {
  afterAll(() => db?.drop());

  it("logs: the first poll only sets the cursor, later polls return each log once", async () => {
    const f = fakeMirror();
    const clock = createManualClock(1_700_000_000_000);
    const poller = createMirrorPoller({ db: db!.pool, mirror: f.mirror, clock });
    const watch = { kind: "logs" as const, contractId: "0.0.5" };
    f.logs.push(f.log("1699999999.000000001")); // before start: never emitted
    expect(await poller.pollLogs(watch)).toEqual([]);
    expect(f.calls).toHaveLength(0);

    f.logs.push(f.log("1700000001.000000001"), f.log("1700000002.000000009"));
    const first = await poller.pollLogs(watch);
    expect(first.map((l) => l.timestamp)).toEqual(["1700000001.000000001", "1700000002.000000009"]);
    expect(await poller.pollLogs(watch)).toEqual([]);
    expect(f.calls.at(-1)!.fromTimestamp).toBe("1700000002.000000009");

    f.logs.push(f.log("1700000003.000000000"));
    expect((await poller.pollLogs(watch)).map((l) => l.timestamp)).toEqual(["1700000003.000000000"]);

    // a new poller instance resumes from the stored cursor
    const again = createMirrorPoller({ db: db!.pool, mirror: f.mirror, clock });
    expect(await again.pollLogs(watch)).toEqual([]);
  });

  it("topic: cursor starts at the latest sequence, then returns new messages once", async () => {
    const f = fakeMirror();
    f.messages.push(f.msg(1), f.msg(2));
    const poller = createMirrorPoller({ db: db!.pool, mirror: f.mirror });
    const watch = { kind: "topic" as const, topicId: "0.0.7" };
    expect(await poller.pollTopic(watch)).toEqual([]);
    f.messages.push(f.msg(3), f.msg(4));
    expect((await poller.pollTopic(watch)).map((m) => m.sequenceNumber)).toEqual([3, 4]);
    expect(await poller.pollTopic(watch)).toEqual([]);
    expect(f.calls.at(-1)!.sequenceNumberGt).toBe(4);
  });

  it("balance: reports changes with the previous value, hbar and token", async () => {
    const f = fakeMirror();
    const poller = createMirrorPoller({ db: db!.pool, mirror: f.mirror });
    const hbar = { kind: "balance" as const, accountId: "0.0.1" };
    const token = { kind: "balance" as const, accountId: "0.0.1", tokenId: "0.0.5449" };
    expect(await poller.poll(hbar)).toBeUndefined(); // first observation
    expect(await poller.poll(hbar)).toBeUndefined(); // unchanged
    f.setHbar(90);
    expect(await poller.poll(hbar)).toEqual({ kind: "balance", watch: hbar, balance: "90", previous: "100" });
    expect(await poller.poll(token)).toBeUndefined();
    f.tokens.set("0.0.5449", 5_000_000n);
    expect(await poller.poll(token)).toMatchObject({ balance: "5000000", previous: "0" });
  });

  it("keeps cursors separate per scope and source", () => {
    expect(cursorKey({ kind: "logs", contractId: "0.0.5" }, "a")).not.toBe(cursorKey({ kind: "logs", contractId: "0.0.5" }, "b"));
    expect(cursorKey({ kind: "logs", contractId: "0.0.5", topic0: "0xab" })).not.toBe(cursorKey({ kind: "logs", contractId: "0.0.5" }));
  });
});
