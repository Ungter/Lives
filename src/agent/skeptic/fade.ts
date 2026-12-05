// Optional independent identity: with SKEPTIC_FADE=1 the Skeptic "fades" takes it rates high severity by opening a PAPER position on the
// opposite exposure. Nothing is sent to any chain: a database row plus a SKEPTIC_REVIEW envelope (phase "fade_opened") on
// SKEPTIC_HCS_TOPIC_ID, so the N11 leaderboard can score the Skeptic's track record later. The ERC-8004 identity (lane X, N5) plugs in
// through `identity`: a fixed id or a resolver the identity module supplies.
import type { Db } from "../../db/client.js";
import { buildEnvelope } from "../../hcs/envelope.js";
import { systemClock } from "../../lib/clock.js";
import { hashJson } from "../../lib/hash.js";
import { createLogger, type Logger } from "../../lib/log.js";
import type { Clock, HcsPublisher } from "../../shared/ports.js";
import { ThesisSchema, type Exposure, type JsonObject, type MarketSnapshot, type Thesis } from "../../shared/schemas.js";
import type { ObjectionRecord, SkepticReview } from "./schema.js";
import { hasHighSeverity } from "./verdict.js";

/** ERC-8004 identity of the Skeptic: a fixed agent id string, or a resolver (lane X's identity module). */
export type SkepticIdentity = string | (() => string | undefined | Promise<string | undefined>);

export interface FadeRecord {
  /** Deterministic per take: one fade per take. */
  id: string;
  takeId: string;
  userId: string;
  /** ERC-8004 agent id the fade is attributed to, when configured. */
  identity?: string;
  /** Direction of the paper position (the opposite of the take's). */
  direction: Thesis["direction"];
  exposures: Exposure[];
  horizonDays: number;
  amountUsd: number;
  /** USD price per asset when the fade opened (from the market snapshot); scoring uses it as the entry. */
  entryPrices: Record<string, number>;
  /** The high-severity objections that triggered the fade. */
  objections: ObjectionRecord[];
  reviewHash: string;
  status: "open" | "closed";
  openedAt: string;
  closesAt: string;
  hcs?: { topicId: string; seq: number; dryRun: boolean };
  hash: string;
}

export interface FadeStore {
  /** Inserts the fade unless the take already has one; returns the stored record and whether it was created now. */
  open(record: FadeRecord): Promise<{ record: FadeRecord; created: boolean }>;
  get(takeId: string): Promise<FadeRecord | undefined>;
  list(options?: { status?: FadeRecord["status"]; limit?: number }): Promise<FadeRecord[]>;
  /** Records where the fade's envelope landed. */
  setHcs(takeId: string, hcs: NonNullable<FadeRecord["hcs"]>): Promise<void>;
}

/** The other side of a thesis: signs and event sides flipped, direction mirrored, a single deadline kill condition. */
export function invertThesis(thesis: Thesis, nowSec: number): Thesis {
  const direction: Thesis["direction"] = thesis.direction === "long" ? "short" : thesis.direction === "short" ? "long" : "relative";
  return ThesisSchema.parse({
    direction,
    exposures: thesis.exposures.map((e) => ({ ...e, sign: e.sign === 1 ? -1 : 1 })),
    ...(thesis.events ? { events: thesis.events.map((ev) => ({ ...ev, side: ev.side === "yes" ? "no" : "yes" })) } : {}),
    horizonDays: thesis.horizonDays,
    confidence: 0.5,
    assumptions: ["The take the Skeptic objected to does not play out."],
    killConditions: [{ kind: "timeAfter", unix: nowSec + Math.max(1, Math.round(thesis.horizonDays * 86_400)) }],
  });
}

export function createMemoryFadeStore(): FadeStore {
  const rows = new Map<string, FadeRecord>();
  return {
    async open(record) {
      const existing = rows.get(record.takeId);
      if (existing) return { record: existing, created: false };
      rows.set(record.takeId, record);
      return { record, created: true };
    },
    async get(takeId) {
      return rows.get(takeId);
    },
    async list(options = {}) {
      return [...rows.values()].filter((r) => !options.status || r.status === options.status).slice(0, options.limit ?? 100);
    },
    async setHcs(takeId, hcs) {
      const row = rows.get(takeId);
      if (row) rows.set(takeId, { ...row, hcs });
    },
  };
}

interface FadeRow {
  id: string;
  take_id: string;
  user_id: string;
  identity: string | null;
  direction: Thesis["direction"];
  exposures: Exposure[];
  horizon_days: string;
  amount_usd: string;
  entry_prices: Record<string, number>;
  objections: ObjectionRecord[];
  review_hash: string;
  status: "open" | "closed";
  opened_at: Date;
  closes_at: Date;
  hcs_topic: string | null;
  hcs_seq: string | null;
  hcs_dry_run: boolean | null;
  hash: string;
}

function fromRow(row: FadeRow): FadeRecord {
  return {
    id: row.id,
    takeId: row.take_id,
    userId: row.user_id,
    ...(row.identity ? { identity: row.identity } : {}),
    direction: row.direction,
    exposures: row.exposures,
    horizonDays: Number(row.horizon_days),
    amountUsd: Number(row.amount_usd),
    entryPrices: row.entry_prices,
    objections: row.objections,
    reviewHash: row.review_hash,
    status: row.status,
    openedAt: row.opened_at.toISOString(),
    closesAt: row.closes_at.toISOString(),
    ...(row.hcs_topic && row.hcs_seq !== null ? { hcs: { topicId: row.hcs_topic, seq: Number(row.hcs_seq), dryRun: row.hcs_dry_run ?? true } } : {}),
    hash: row.hash,
  };
}

/** skeptic_fades (migration 022). */
export function createPgFadeStore(db: Db): FadeStore {
  const columns = "id, take_id, user_id, identity, direction, exposures, horizon_days, amount_usd, entry_prices, objections, review_hash, status, opened_at, closes_at, hcs_topic, hcs_seq, hcs_dry_run, hash";
  return {
    async open(record) {
      const inserted = await db.query<FadeRow>(
        `INSERT INTO skeptic_fades (id, take_id, user_id, identity, direction, exposures, horizon_days, amount_usd, entry_prices, objections, review_hash, status, opened_at, closes_at, hash)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15)
         ON CONFLICT (take_id) DO NOTHING RETURNING ${columns}`,
        [
          record.id,
          record.takeId,
          record.userId,
          record.identity ?? null,
          record.direction,
          JSON.stringify(record.exposures),
          record.horizonDays,
          record.amountUsd,
          JSON.stringify(record.entryPrices),
          JSON.stringify(record.objections),
          record.reviewHash,
          record.status,
          record.openedAt,
          record.closesAt,
          record.hash,
        ],
      );
      if (inserted.rows[0]) return { record: fromRow(inserted.rows[0]), created: true };
      const existing = await db.query<FadeRow>(`SELECT ${columns} FROM skeptic_fades WHERE take_id = $1`, [record.takeId]);
      return { record: fromRow(existing.rows[0]!), created: false };
    },
    async get(takeId) {
      const { rows } = await db.query<FadeRow>(`SELECT ${columns} FROM skeptic_fades WHERE take_id = $1`, [takeId]);
      return rows[0] ? fromRow(rows[0]) : undefined;
    },
    async list(options = {}) {
      const { rows } = await db.query<FadeRow>(
        `SELECT ${columns} FROM skeptic_fades WHERE ($1::text IS NULL OR status = $1) ORDER BY opened_at DESC LIMIT $2`,
        [options.status ?? null, options.limit ?? 100],
      );
      return rows.map(fromRow);
    },
    async setHcs(takeId, hcs) {
      await db.query("UPDATE skeptic_fades SET hcs_topic = $2, hcs_seq = $3, hcs_dry_run = $4 WHERE take_id = $1", [takeId, hcs.topicId, hcs.seq, hcs.dryRun]);
    },
  };
}

export interface FadeDeps {
  store: FadeStore;
  hcs: HcsPublisher;
  /** SKEPTIC_HCS_TOPIC_ID; without it the envelope goes to the agent topic. */
  topicId?: string;
  identity?: SkepticIdentity;
  clock?: Clock;
  logger?: Logger;
}

export interface OpenFadeInput {
  userId: string;
  take: { id: string; amountUsd: number };
  thesis: Thesis;
  review: SkepticReview;
  snapshot?: MarketSnapshot;
}

export const fadeIdFor = (takeId: string): string => `fade_${hashJson({ fade: takeId }).slice(7, 23)}`;

async function resolveIdentity(identity: SkepticIdentity | undefined): Promise<string | undefined> {
  if (identity === undefined) return undefined;
  const value = typeof identity === "function" ? await identity() : identity;
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

/** Entry prices (USD) of the thesis' assets that the snapshot knows. */
function entryPricesFor(thesis: Thesis, snapshot: MarketSnapshot | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!snapshot) return out;
  for (const asset of new Set(thesis.exposures.flatMap((e) => e.assets))) {
    const tick = snapshot.prices[`${asset}/USD`];
    if (tick) out[asset] = tick.price;
  }
  return out;
}

/**
 * Opens the paper fade when the FINAL round of the review contains a high-severity objection. Idempotent per take. Never sends a
 * transaction. Returns undefined when nothing qualifies.
 */
export async function openFade(deps: FadeDeps, input: OpenFadeInput): Promise<FadeRecord | undefined> {
  const logger = deps.logger ?? createLogger("skeptic");
  const clock = deps.clock ?? systemClock;
  const final = input.review.rounds[input.review.rounds.length - 1]!.objections;
  // A model outage is not a rating: only objections the model (or a code check) actually raised at high severity count.
  if (input.review.unavailable || !hasHighSeverity(final)) return undefined;

  const nowMs = clock.now();
  const inverted = invertThesis(input.thesis, Math.floor(nowMs / 1000));
  const identity = await resolveIdentity(deps.identity);
  const base = {
    id: fadeIdFor(input.take.id),
    takeId: input.take.id,
    userId: input.userId,
    ...(identity ? { identity } : {}),
    direction: inverted.direction,
    exposures: inverted.exposures,
    horizonDays: inverted.horizonDays,
    amountUsd: input.take.amountUsd,
    entryPrices: entryPricesFor(input.thesis, input.snapshot),
    objections: final.filter((o) => o.severity === "high"),
    reviewHash: input.review.hash,
    status: "open" as const,
    openedAt: new Date(nowMs).toISOString(),
    closesAt: new Date(nowMs + inverted.horizonDays * 86_400_000).toISOString(),
  };
  const opened = await deps.store.open({ ...base, hash: hashJson(base) });
  if (!opened.created) return opened.record;

  const record = opened.record;
  try {
    const body: JsonObject = {
      phase: "fade_opened",
      paper: true,
      fadeId: record.id,
      takeId: record.takeId,
      ...(record.identity ? { identity: record.identity } : {}),
      direction: record.direction,
      exposures: record.exposures.map((e) => ({ factor: e.factor, sign: e.sign, assets: e.assets })),
      horizonDays: record.horizonDays,
      amountUsd: record.amountUsd,
      entryPrices: record.entryPrices,
      objections: record.objections.map((o) => ({ kind: o.kind, severity: o.severity, ...(o.legId ? { legId: o.legId } : {}), detail: o.detail.slice(0, 200) })),
    };
    const envelope = buildEnvelope({
      type: "SKEPTIC_REVIEW",
      // No takeId: this belongs to the Skeptic's own topic, not the take's.
      hashes: { review: record.reviewHash as `sha256:${string}`, fade: record.hash as `sha256:${string}` },
      body,
      ts: record.openedAt,
    });
    const sent = await deps.hcs.publish(envelope, deps.topicId ? { topicId: deps.topicId } : undefined);
    const hcs = { topicId: sent.topicId, seq: sent.seq, dryRun: sent.dryRun };
    await deps.store.setHcs(record.takeId, hcs);
    return { ...record, hcs };
  } catch (err) {
    logger.warn("fade envelope failed", { takeId: record.takeId, err: String(err) });
    return record;
  }
}
