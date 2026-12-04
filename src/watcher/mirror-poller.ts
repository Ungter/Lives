// Mirror-node poller with cursors persisted in watcher_state: contract logs, HCS topic messages and balances.
// The first poll of a source only sets the cursor (no historical replay); later polls return what is new.
import type { Queryable } from "../db/client.js";
import { systemClock } from "../lib/clock.js";
import type { MirrorClient, MirrorContractLog, MirrorTopicMessage } from "../lib/mirror.js";
import type { Clock } from "../shared/ports.js";

export type MirrorWatch =
  | { kind: "logs"; contractId: string; topic0?: string }
  | { kind: "topic"; topicId: string }
  | { kind: "balance"; accountId: string; tokenId?: string };

export type MirrorEvent =
  | { kind: "logs"; watch: Extract<MirrorWatch, { kind: "logs" }>; logs: MirrorContractLog[] }
  | { kind: "topic"; watch: Extract<MirrorWatch, { kind: "topic" }>; messages: MirrorTopicMessage[] }
  | { kind: "balance"; watch: Extract<MirrorWatch, { kind: "balance" }>; balance: string; previous: string };

export interface MirrorPoller {
  pollLogs(watch: Extract<MirrorWatch, { kind: "logs" }>): Promise<MirrorContractLog[]>;
  pollTopic(watch: Extract<MirrorWatch, { kind: "topic" }>): Promise<MirrorTopicMessage[]>;
  pollBalance(watch: Extract<MirrorWatch, { kind: "balance" }>): Promise<{ balance: string; previous: string } | undefined>;
  /** Polls one source and returns an event when something is new. */
  poll(watch: MirrorWatch): Promise<MirrorEvent | undefined>;
}

export const cursorKey = (watch: MirrorWatch, scope = "mirror"): string => {
  switch (watch.kind) {
    case "logs":
      return `${scope}:logs:${watch.contractId}:${watch.topic0 ?? "*"}`;
    case "topic":
      return `${scope}:topic:${watch.topicId}`;
    case "balance":
      return `${scope}:balance:${watch.accountId}:${watch.tokenId ?? "hbar"}`;
  }
};

/** "sec.nanos" -> comparable bigint nanoseconds. */
export function timestampNanos(ts: string): bigint {
  const [sec = "0", nanos = "0"] = ts.split(".");
  return BigInt(sec) * 1_000_000_000n + BigInt(nanos.padEnd(9, "0").slice(0, 9));
}

export function nanosToTimestamp(n: bigint): string {
  return `${n / 1_000_000_000n}.${(n % 1_000_000_000n).toString().padStart(9, "0")}`;
}

export interface MirrorPollerDeps {
  db: Queryable;
  mirror: MirrorClient;
  clock?: Clock;
  /** Key prefix, so several networks can share the table. Default "mirror". */
  scope?: string;
  /** Page size for logs and topic messages. Default 100. */
  limit?: number;
}

export function createMirrorPoller(deps: MirrorPollerDeps): MirrorPoller {
  const { db, mirror, clock = systemClock, scope = "mirror", limit = 100 } = deps;

  async function getCursor<T>(key: string): Promise<T | undefined> {
    const res = await db.query<{ value: T }>("SELECT value FROM watcher_state WHERE key = $1", [key]);
    return res.rows[0]?.value;
  }
  async function setCursor(key: string, value: unknown): Promise<void> {
    await db.query(
      "INSERT INTO watcher_state (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
      [key, JSON.stringify(value)],
    );
  }

  const poller: MirrorPoller = {
    async pollLogs(watch) {
      const key = cursorKey(watch, scope);
      const cursor = await getCursor<{ ts: string }>(key);
      if (!cursor) {
        await setCursor(key, { ts: nanosToTimestamp(BigInt(clock.now()) * 1_000_000n) });
        return [];
      }
      const logs = await mirror.getContractLogs(watch.contractId, { fromTimestamp: cursor.ts, order: "asc", limit, topic0: watch.topic0 });
      const fresh = logs.filter((l) => timestampNanos(l.timestamp) > timestampNanos(cursor.ts));
      if (fresh.length === 0) return [];
      const newest = fresh.reduce((max, l) => (timestampNanos(l.timestamp) > max ? timestampNanos(l.timestamp) : max), 0n);
      await setCursor(key, { ts: nanosToTimestamp(newest) });
      return fresh;
    },

    async pollTopic(watch) {
      const key = cursorKey(watch, scope);
      const cursor = await getCursor<{ seq: number }>(key);
      if (!cursor) {
        const latest = await mirror.getTopicMessages(watch.topicId, { limit: 1, order: "desc", maxPages: 1 });
        await setCursor(key, { seq: latest[0]?.sequenceNumber ?? 0 });
        return [];
      }
      const messages = await mirror.getTopicMessages(watch.topicId, { sequenceNumberGt: cursor.seq, order: "asc", limit });
      const fresh = messages.filter((m) => m.sequenceNumber > cursor.seq);
      if (fresh.length === 0) return [];
      await setCursor(key, { seq: Math.max(...fresh.map((m) => m.sequenceNumber)) });
      return fresh;
    },

    async pollBalance(watch) {
      const key = cursorKey(watch, scope);
      const balance = watch.tokenId
        ? (await mirror.getTokenBalance(watch.accountId, watch.tokenId)).toString()
        : String((await mirror.getAccount(watch.accountId)).balance.balance);
      const previous = await getCursor<{ balance: string }>(key);
      await setCursor(key, { balance });
      if (!previous || previous.balance === balance) return undefined;
      return { balance, previous: previous.balance };
    },

    async poll(watch) {
      switch (watch.kind) {
        case "logs": {
          const logs = await poller.pollLogs(watch);
          return logs.length > 0 ? { kind: "logs", watch, logs } : undefined;
        }
        case "topic": {
          const messages = await poller.pollTopic(watch);
          return messages.length > 0 ? { kind: "topic", watch, messages } : undefined;
        }
        case "balance": {
          const change = await poller.pollBalance(watch);
          return change ? { kind: "balance", watch, ...change } : undefined;
        }
      }
    },
  };
  return poller;
}
