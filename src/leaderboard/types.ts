// Leaderboard (PROPOSAL 6.16, N11): types shared by the timeline sources, the scorer and the surfaces (API, CLI).
import type { HcsEnvelope, Network } from "../shared/schemas.js";

/** One HCS message of a timeline, wherever it was read from. */
export interface TimelineMessage {
  topicId: string;
  seq: number;
  envelope: HcsEnvelope;
  /** Local dry-run messages (never sent); the mirror node has none. */
  dryRun: boolean;
  consensusTimestamp?: string;
  /** Hash the local index recorded for this message; the scorer recomputes it from the envelope (tamper check). */
  hash?: string;
}

/** Where a take came from, as far as the source knows (the local database knows more than the mirror node). */
export interface TakeOrigin {
  postId?: string;
  userId?: string;
  xUserId?: string;
  handle?: string;
}

/** Result of cross-checking a transaction id against the mirror node. `unavailable` = could not be checked (not held against the take). */
export type TxStatus = "ok" | "failed" | "missing" | "unavailable";

export interface TimelineData {
  messages: TimelineMessage[];
  origins?: Record<string, TakeOrigin>;
  /** X post id -> handle, to attribute takes whose only link to an author is refs.post. */
  handles?: Record<string, string>;
  /** Objects whose hashes the envelopes carry (takeId -> hash name -> candidate objects), checked with verifyHashes. */
  objects?: Record<string, Record<string, unknown[]>>;
  txStatus?: Record<string, TxStatus>;
}

export interface TimelineSource {
  readonly kind: "local" | "mirror";
  load(): Promise<TimelineData>;
}

/** What turns token amounts into USD: catalog decimals, the dollar-pegged assets, and optional fixed prices for everything else. */
export interface PriceBook {
  decimals: Record<string, number>;
  /** Asset ids valued at exactly 1 USD. */
  stable: string[];
  /** USD price per asset id for non-stable assets; an asset without a price leaves its take unpriced (excluded). */
  usd?: Record<string, number>;
}

export interface ComputeOptions {
  network: Network;
  source: "local" | "mirror" | "memory";
  prices: PriceBook;
  /** ERC-8004 agent id of the agent, shown as the label of its standing. */
  agentId?: string;
}

export interface ConvictionTrajectory {
  start: number;
  end: number;
  min: number;
  max: number;
  points: { ts: string; value: number }[];
}

export type TakeState = "closed" | "open" | "excluded";

export interface TakeScore {
  takeId: string;
  state: TakeState;
  /** Why the take is not scored (state "excluded"), e.g. hash_mismatch, tx_failed:<id>, cost_unpriced, proceeds_missing. */
  reasons: string[];
  authorId: string;
  postId: string | null;
  dryRun: boolean;
  openedAt: string | null;
  closedAt: string | null;
  durationSec: number | null;
  costMicros: number | null;
  proceedsMicros: number | null;
  pnlMicros: number | null;
  costUsd: number | null;
  pnlUsd: number | null;
  /** pnl / cost, 6 decimals. */
  returnPct: number | null;
  win: boolean | null;
  killReason: string | null;
  exitSource: string | null;
  trims: number;
  conviction: ConvictionTrajectory | null;
  messages: number;
}

export interface Standing {
  id: string;
  kind: "author" | "agent" | "skeptic";
  label: string | null;
  /** Scored takes: closed + open. */
  takes: number;
  closed: number;
  open: number;
  wins: number;
  losses: number;
  winRate: number | null;
  totalPnlMicros: number;
  totalCostMicros: number;
  totalPnlUsd: number;
  /** total pnl / total cost over closed takes. */
  totalPnlPct: number | null;
  /** Mean of the per-take returns. */
  avgPnlPct: number | null;
  /** Worst single take return. */
  worstTakePct: number | null;
  /** Largest peak-to-trough fall of cumulative realized P&L (closed takes in close order), USD and as a fraction of the total cost. */
  worstDrawdownUsd: number;
  worstDrawdownPct: number | null;
  takeIds: string[];
}

export interface Leaderboard {
  version: 1;
  network: Network;
  source: ComputeOptions["source"];
  method: string;
  counts: { messages: number; takes: number; closed: number; open: number; excluded: number; dryRunTakes: number; fades: number; unscoredFades: number };
  authors: Standing[];
  agents: Standing[];
  takes: TakeScore[];
  /** Hash of every input that affects the result (message content hashes, price book, origins, tx statuses). */
  inputsHash: string;
  /** hashJson of this object without `hash`: recomputing from the same timeline gives the same value. */
  hash: string;
}
