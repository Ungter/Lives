// Persistence of the X bot: mention rows (exactly-once processing), the reply ledger, cursors, API cost and the bound-user lookup.
// Postgres is the real store; the memory store backs tests and database-free runs with the same semantics.
import { withTransaction, type Db } from "../db/client.js";
import type { HcsEnvelope } from "../shared/schemas.js";

export type MentionStatus = "received" | "processed" | "unbound" | "invalid" | "ignored" | "failed";

export interface MentionRecord {
  postId: string;
  status: MentionStatus;
  userId?: string;
  command?: string;
  parsed?: unknown;
  takeId?: string;
}

/** What processing a mention decided; persisted as the mention row's final state. */
export interface MentionResult {
  status: Exclude<MentionStatus, "received">;
  userId?: string;
  command?: string;
  parsed?: unknown;
  takeId?: string;
}

export type FollowUpType = "TAKE_OPENED" | "TRIM" | "EXIT" | "POSTMORTEM";
export const FOLLOW_UP_TYPES: readonly FollowUpType[] = ["TAKE_OPENED", "TRIM", "EXIT", "POSTMORTEM"];

/** A take event worth a reply in the thread the take came from. */
export interface FollowUpEvent {
  /** hcs_messages.id: the follow-up cursor. */
  id: number;
  takeId: string;
  type: FollowUpType;
  /** X post the take was created from (the thread to reply in). */
  postId: string;
  userId: string;
  envelope?: HcsEnvelope;
  dryRun: boolean;
}

export interface ReplyClaim {
  key: string;
  kind: string;
  takeId?: string;
  mentionPostId?: string;
  inReplyTo?: string;
  textHash?: string;
}

export interface CostRecord {
  usd: number;
  kind: "read" | "reply";
  endpoint: string;
  takeId?: string;
  tweetId?: string;
}

export interface BoundUser {
  userId: string;
  hederaAccount: string;
}

export interface XbotStore {
  /**
   * Runs `work` under an exclusive claim on the mention post id (unique row + FOR UPDATE). A mention that already reached a final
   * status is returned as a duplicate without calling `work`. When `work` throws nothing is persisted and the mention is retried later.
   */
  withMention(postId: string, work: (current: MentionRecord) => Promise<MentionResult>): Promise<{ duplicate: boolean; record: MentionRecord }>;
  getMention(postId: string): Promise<MentionRecord | undefined>;
  getSinceId(): Promise<string | undefined>;
  setSinceId(id: string): Promise<void>;
  getHcsCursor(): Promise<number>;
  setHcsCursor(id: number): Promise<void>;
  /** The user bound to this X account: x_user_id set AND a verified wallet (users.hedera_account). */
  findBoundUser(xUserId: string): Promise<BoundUser | undefined>;
  /** Reserves a reply key; true only for the caller that created it. */
  claimReply(claim: ReplyClaim): Promise<boolean>;
  completeReply(key: string, result: { tweetId?: string; posted: boolean; dryRun: boolean }): Promise<void>;
  /** Frees a claim whose send failed transiently so a later run can try again. */
  releaseReply(key: string): Promise<void>;
  recordCost(cost: CostRecord): Promise<void>;
  /** USD spent on the X API since the timestamp (epoch ms). */
  spentSince(sinceMs: number): Promise<number>;
  /** Follow-up events after the cursor, oldest first. */
  followUps(afterId: number, limit: number): Promise<FollowUpEvent[]>;
}

export const X_API_ASSET = "X_API";

// --- Postgres -----------------------------------------------------------------------------------------------------------------

const SINCE_KEY = "xbot:since_id";
const HCS_CURSOR_KEY = "xbot:hcs_cursor";

interface MentionRow {
  post_id: string;
  status: MentionStatus;
  user_id: string | null;
  command: string | null;
  parsed: unknown;
  take_id: string | null;
}

const toRecord = (r: MentionRow): MentionRecord => ({
  postId: r.post_id,
  status: r.status,
  ...(r.user_id ? { userId: r.user_id } : {}),
  ...(r.command ? { command: r.command } : {}),
  ...(r.parsed !== null && r.parsed !== undefined ? { parsed: r.parsed } : {}),
  ...(r.take_id ? { takeId: r.take_id } : {}),
});

export function createPgXbotStore(db: Db): XbotStore {
  async function getState<T>(key: string): Promise<T | undefined> {
    const { rows } = await db.query<{ value: T }>("SELECT value FROM watcher_state WHERE key = $1", [key]);
    return rows[0]?.value;
  }
  async function setState(key: string, value: unknown): Promise<void> {
    await db.query(
      "INSERT INTO watcher_state (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
      [key, JSON.stringify(value)],
    );
  }

  return {
    async withMention(postId, work) {
      return withTransaction(db, async (tx) => {
        await tx.query("INSERT INTO mentions (post_id) VALUES ($1) ON CONFLICT (post_id) DO NOTHING", [postId]);
        const { rows } = await tx.query<MentionRow>("SELECT post_id, status, user_id, command, parsed, take_id FROM mentions WHERE post_id = $1 FOR UPDATE", [postId]);
        const current = toRecord(rows[0] as MentionRow);
        if (current.status !== "received") return { duplicate: true, record: current };
        const result = await work(current);
        // user_id and take_id are foreign keys: only reference rows that exist.
        await tx.query(
          `UPDATE mentions SET status = $2, command = $3, parsed = $4::jsonb,
             user_id = (SELECT id FROM users WHERE id = $5), take_id = (SELECT id FROM takes WHERE id = $6)
           WHERE post_id = $1`,
          [postId, result.status, result.command ?? null, result.parsed === undefined ? null : JSON.stringify(result.parsed), result.userId ?? null, result.takeId ?? null],
        );
        return { duplicate: false, record: { ...current, ...result } };
      });
    },

    async getMention(postId) {
      const { rows } = await db.query<MentionRow>("SELECT post_id, status, user_id, command, parsed, take_id FROM mentions WHERE post_id = $1", [postId]);
      return rows[0] ? toRecord(rows[0]) : undefined;
    },

    async getSinceId() {
      return (await getState<{ id: string }>(SINCE_KEY))?.id;
    },
    async setSinceId(id) {
      await setState(SINCE_KEY, { id });
    },
    async getHcsCursor() {
      return (await getState<{ id: number }>(HCS_CURSOR_KEY))?.id ?? 0;
    },
    async setHcsCursor(id) {
      await setState(HCS_CURSOR_KEY, { id });
    },

    async findBoundUser(xUserId) {
      const { rows } = await db.query<{ id: string; hedera_account: string }>("SELECT id, hedera_account FROM users WHERE x_user_id = $1 AND hedera_account IS NOT NULL", [xUserId]);
      return rows[0] ? { userId: rows[0].id, hederaAccount: rows[0].hedera_account } : undefined;
    },

    async claimReply(c) {
      const { rowCount } = await db.query(
        `INSERT INTO xbot_replies (reply_key, kind, take_id, mention_post_id, in_reply_to, text_hash)
         VALUES ($1, $2, (SELECT id FROM takes WHERE id = $3), $4, $5, $6) ON CONFLICT (reply_key) DO NOTHING`,
        [c.key, c.kind, c.takeId ?? null, c.mentionPostId ?? null, c.inReplyTo ?? null, c.textHash ?? null],
      );
      return (rowCount ?? 0) > 0;
    },
    async completeReply(key, r) {
      await db.query("UPDATE xbot_replies SET tweet_id = $2, posted = $3, dry_run = $4 WHERE reply_key = $1", [key, r.tweetId ?? null, r.posted, r.dryRun]);
    },
    async releaseReply(key) {
      await db.query("DELETE FROM xbot_replies WHERE reply_key = $1 AND NOT posted", [key]);
    },

    async recordCost(c) {
      await db.query("INSERT INTO spend_records (take_id, usd, asset, kind, tx_id) VALUES ($1, $2, $3, 'data', $4)", [c.takeId ?? null, c.usd, X_API_ASSET, c.tweetId ?? null]);
    },
    async spentSince(sinceMs) {
      const { rows } = await db.query<{ total: string }>("SELECT COALESCE(SUM(usd), 0)::text AS total FROM spend_records WHERE asset = $1 AND created_at > $2::timestamptz", [
        X_API_ASSET,
        new Date(sinceMs).toISOString(),
      ]);
      return Number(rows[0]?.total ?? 0);
    },

    async followUps(afterId, limit) {
      const { rows } = await db.query<{ id: string; take_id: string; type: FollowUpType; envelope: HcsEnvelope | null; dry_run: boolean; source_post_id: string; user_id: string }>(
        `SELECT m.id, m.take_id, m.type, m.envelope, m.dry_run, t.source_post_id, t.user_id
           FROM hcs_messages m JOIN takes t ON t.id = m.take_id
          WHERE m.id > $1 AND m.type = ANY($2::text[]) AND t.source = 'x' AND t.source_post_id IS NOT NULL
          ORDER BY m.id LIMIT $3`,
        [afterId, [...FOLLOW_UP_TYPES], limit],
      );
      return rows.map((r) => ({
        id: Number(r.id),
        takeId: r.take_id,
        type: r.type,
        postId: r.source_post_id,
        userId: r.user_id,
        dryRun: r.dry_run,
        ...(r.envelope ? { envelope: r.envelope } : {}),
      }));
    },
  };
}

// --- Memory (tests, database-free runs) -----------------------------------------------------------------------------------------

export interface MemoryXbotStore extends XbotStore {
  /** Test helpers standing in for the app (binding) and the executor/HCS publisher (follow-up events). */
  bindUser(xUserId: string, userId: string, hederaAccount?: string): void;
  pushFollowUp(event: Omit<FollowUpEvent, "id">): FollowUpEvent;
  readonly mentions: Map<string, MentionRecord>;
  readonly replies: Map<string, ReplyClaim & { tweetId?: string; posted: boolean; dryRun: boolean }>;
  readonly costs: CostRecord[];
}

export function createMemoryXbotStore(options: { now?: () => number } = {}): MemoryXbotStore {
  const now = options.now ?? (() => Date.now());
  const mentions = new Map<string, MentionRecord>();
  const replies: MemoryXbotStore["replies"] = new Map();
  const costs: (CostRecord & { at: number })[] = [];
  const bound = new Map<string, BoundUser>();
  const events: FollowUpEvent[] = [];
  const locks = new Map<string, Promise<unknown>>();
  let since: string | undefined;
  let hcsCursor = 0;

  return {
    mentions,
    replies,
    costs,
    bindUser: (xUserId, userId, hederaAccount = "0.0.1001") => void bound.set(xUserId, { userId, hederaAccount }),
    pushFollowUp(event) {
      const full = { ...event, id: events.length + 1 };
      events.push(full);
      return full;
    },

    async withMention(postId, work) {
      // Same exclusivity as the row lock: calls for one post id run one after another.
      const previous = locks.get(postId) ?? Promise.resolve();
      const run = previous.catch(() => undefined).then(async () => {
        const existing = mentions.get(postId);
        if (existing && existing.status !== "received") return { duplicate: true, record: existing };
        const current: MentionRecord = existing ?? { postId, status: "received" };
        const result = await work(current);
        const record: MentionRecord = { postId, ...result };
        mentions.set(postId, record);
        return { duplicate: false, record };
      });
      locks.set(postId, run);
      return run;
    },
    async getMention(postId) {
      return mentions.get(postId);
    },
    async getSinceId() {
      return since;
    },
    async setSinceId(id) {
      since = id;
    },
    async getHcsCursor() {
      return hcsCursor;
    },
    async setHcsCursor(id) {
      hcsCursor = id;
    },
    async findBoundUser(xUserId) {
      return bound.get(xUserId);
    },
    async claimReply(c) {
      if (replies.has(c.key)) return false;
      replies.set(c.key, { ...c, posted: false, dryRun: true });
      return true;
    },
    async completeReply(key, r) {
      const row = replies.get(key);
      if (row) replies.set(key, { ...row, ...(r.tweetId ? { tweetId: r.tweetId } : {}), posted: r.posted, dryRun: r.dryRun });
    },
    async releaseReply(key) {
      if (replies.get(key)?.posted === false) replies.delete(key);
    },
    async recordCost(c) {
      costs.push({ ...c, at: now() });
    },
    async spentSince(sinceMs) {
      return costs.filter((c) => c.at > sinceMs).reduce((sum, c) => sum + c.usd, 0);
    },
    async followUps(afterId, limit) {
      return events.filter((e) => e.id > afterId).slice(0, limit);
    },
  };
}
