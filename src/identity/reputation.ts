// Take outcome -> ERC-8004 Reputation Registry feedback (PROPOSAL 6.14). When a take closes (EXIT / POSTMORTEM) one record is built:
//   on-chain  giveFeedback(agentId, value, valueDecimals, tag1, tag2, endpoint, feedbackURI, feedbackHash)
//             value/valueDecimals = realized return in percent with 2 decimals (tag1 "tradingYield", tag2 day|week|month|year, the
//             example in the spec's tag table); without cost accounting the signal is the realized P&L in USD (tag1 "pnlUsd").
//   off-chain the spec's feedback file ({agentRegistry, agentId, clientAddress, createdAt, value, valueDecimals, tags, endpoint}) plus a
//             `livingTakes` block with the thesis hash, realized P&L and the kill reason; feedbackHash = keccak256(file text).
// The registry rejects feedback from the agent's owner or an approved operator, so the reporter (clientAddress) must be another account.
import { getAddress, type Hex } from "viem";
import { canonicalJson, hashJson } from "../lib/hash.js";
import type { JsonObject } from "../shared/schemas.js";
import { giveFeedbackTx, keccakText } from "./calldata.js";
import type { Erc8004Registries } from "./registries.js";
import type { TxRequest } from "../shared/schemas.js";

export interface TakeOutcome {
  takeId: string;
  /** Which identity earned it. Default "agent". */
  identityKey?: string;
  thesisHash?: string;
  /** Realized P&L in USD (legs' exit proceeds minus cost). */
  pnlUsd?: number;
  /** Cost basis in USD; with it the signal is a return in percent. */
  costUsd?: number;
  /** Why it closed: the EXIT envelope's reason ("kill condition priceCross", "user", "conviction"...). */
  killReason?: string;
  exitSource?: string;
  openedAt?: string;
  closedAt?: string;
  postmortemHash?: string;
}

export type ReputationStatus = "dry_run" | "sent" | "failed" | "blocked_self_feedback" | "no_signal" | "no_registry" | "unregistered";
export type OutcomeKind = "win" | "loss" | "flat" | "unknown";

export interface FeedbackPayload {
  /** int128 as a decimal string. */
  value: string;
  valueDecimals: number;
  tag1: string;
  tag2: string;
  endpoint: string;
  feedbackURI: string;
  feedbackHash: Hex;
}

export interface ReputationRecord {
  id: string;
  identityKey: string;
  takeId: string;
  outcome: OutcomeKind;
  status: ReputationStatus;
  dryRun: boolean;
  agentId?: string;
  agentRegistry?: string;
  reporter?: string;
  returnPct?: number;
  pnlUsd?: number;
  thesisHash?: string;
  killReason?: string;
  exitSource?: string;
  feedback?: FeedbackPayload;
  /** The off-chain feedback file (also served at /identity/feedback/<id>.json). */
  file?: JsonObject;
  /** giveFeedback calldata, when the record is sendable. */
  tx?: TxRequest;
  txId?: string;
  error?: string;
  hcs?: { topicId: string; seq: number; dryRun: boolean };
  hash: string;
  createdAt: string;
}

export const reputationId = (identityKey: string, takeId: string): string => `rep_${hashJson({ identityKey, takeId }).slice("sha256:".length, "sha256:".length + 16)}`;

const DAY_MS = 86_400_000;

/** tag2 of a tradingYield signal: the horizon bucket the yield was earned over. */
export function horizonTag(openedAt?: string, closedAt?: string): string {
  if (!openedAt || !closedAt) return "";
  const days = (Date.parse(closedAt) - Date.parse(openedAt)) / DAY_MS;
  if (!Number.isFinite(days) || days < 0) return "";
  return days <= 1.5 ? "day" : days <= 10 ? "week" : days <= 45 ? "month" : "year";
}

export interface Signal {
  value: bigint;
  valueDecimals: number;
  tag1: string;
  tag2: string;
  returnPct?: number;
}

const clampInt = (x: number): bigint => BigInt(Math.max(-1e15, Math.min(1e15, Math.round(x))));

/** The fixed-point signal of an outcome; undefined when the take has no realized P&L to report. */
export function signalOf(o: Pick<TakeOutcome, "pnlUsd" | "costUsd" | "openedAt" | "closedAt">): Signal | undefined {
  if (o.pnlUsd === undefined || !Number.isFinite(o.pnlUsd)) return undefined;
  if (o.costUsd !== undefined && Number.isFinite(o.costUsd) && o.costUsd > 0) {
    const returnPct = (o.pnlUsd / o.costUsd) * 100;
    return { value: clampInt(returnPct * 100), valueDecimals: 2, tag1: "tradingYield", tag2: horizonTag(o.openedAt, o.closedAt), returnPct };
  }
  return { value: clampInt(o.pnlUsd * 100), valueDecimals: 2, tag1: "pnlUsd", tag2: "take" };
}

export function outcomeKind(o: Pick<TakeOutcome, "pnlUsd" | "costUsd">): OutcomeKind {
  if (o.pnlUsd === undefined || !Number.isFinite(o.pnlUsd)) return "unknown";
  const relative = o.costUsd && o.costUsd > 0 ? o.pnlUsd / o.costUsd : undefined;
  const flat = relative === undefined ? Math.abs(o.pnlUsd) < 0.005 : Math.abs(relative) < 0.005;
  return flat ? "flat" : o.pnlUsd > 0 ? "win" : "loss";
}

export interface FeedbackContext {
  registries?: Erc8004Registries;
  agentId?: string;
  /** The account that will call giveFeedback (clientAddress). Must not own or operate the agent. */
  reporter?: string;
  /** The agent owner, to refuse a self-feedback that the registry would revert. */
  owner?: string;
  publicUrl?: string;
  now: Date;
}

/** Builds the record for a closed take; never sends. */
export function buildReputationRecord(outcome: TakeOutcome, ctx: FeedbackContext): ReputationRecord {
  const identityKey = outcome.identityKey ?? "agent";
  const id = reputationId(identityKey, outcome.takeId);
  const signal = signalOf(outcome);
  const kind = outcomeKind(outcome);
  const base = {
    id,
    identityKey,
    takeId: outcome.takeId,
    outcome: kind,
    ...(ctx.agentId !== undefined ? { agentId: ctx.agentId } : {}),
    ...(ctx.registries ? { agentRegistry: ctx.registries.agentRegistry } : {}),
    ...(ctx.reporter ? { reporter: getAddress(ctx.reporter) } : {}),
    ...(signal?.returnPct !== undefined ? { returnPct: signal.returnPct } : {}),
    ...(outcome.pnlUsd !== undefined ? { pnlUsd: outcome.pnlUsd } : {}),
    ...(outcome.thesisHash ? { thesisHash: outcome.thesisHash } : {}),
    ...(outcome.killReason ? { killReason: outcome.killReason } : {}),
    ...(outcome.exitSource ? { exitSource: outcome.exitSource } : {}),
    dryRun: true,
    createdAt: ctx.now.toISOString(),
  };
  const finish = (status: ReputationStatus, extra: Partial<ReputationRecord> = {}): ReputationRecord => {
    const record = { ...base, status, ...extra };
    return { ...record, hash: hashJson(record) };
  };
  if (!signal) return finish("no_signal");
  if (!ctx.registries) return finish("no_registry");
  if (ctx.agentId === undefined) return finish("unregistered");

  const endpoint = ctx.publicUrl ? ctx.publicUrl.replace(/\/+$/, "") + "/" : "";
  const file: JsonObject = {
    agentRegistry: ctx.registries.agentRegistry,
    agentId: Number(ctx.agentId),
    clientAddress: `eip155:${ctx.registries.chainId}:${ctx.reporter ? getAddress(ctx.reporter) : "0x0000000000000000000000000000000000000000"}`,
    createdAt: ctx.now.toISOString(),
    value: Number(signal.value),
    valueDecimals: signal.valueDecimals,
    tag1: signal.tag1,
    tag2: signal.tag2,
    ...(endpoint ? { endpoint } : {}),
    livingTakes: {
      takeId: outcome.takeId,
      outcome: kind,
      ...(outcome.thesisHash ? { thesisHash: outcome.thesisHash } : {}),
      ...(outcome.pnlUsd !== undefined ? { realizedPnlUsd: outcome.pnlUsd } : {}),
      ...(signal.returnPct !== undefined ? { returnPct: signal.returnPct } : {}),
      ...(outcome.killReason ? { killReason: outcome.killReason } : {}),
      ...(outcome.exitSource ? { exitSource: outcome.exitSource } : {}),
      ...(outcome.postmortemHash ? { postmortemHash: outcome.postmortemHash } : {}),
    },
  };
  const text = canonicalJson(file);
  const feedbackURI = ctx.publicUrl ? `${ctx.publicUrl.replace(/\/+$/, "")}/identity/feedback/${id}.json` : `data:application/json;base64,${Buffer.from(text, "utf8").toString("base64")}`;
  const feedback: FeedbackPayload = {
    value: signal.value.toString(),
    valueDecimals: signal.valueDecimals,
    tag1: signal.tag1,
    tag2: signal.tag2,
    endpoint,
    feedbackURI,
    feedbackHash: keccakText(text),
  };
  const tx = giveFeedbackTx(ctx.registries, {
    agentId: BigInt(ctx.agentId),
    value: signal.value,
    valueDecimals: signal.valueDecimals,
    tag1: feedback.tag1,
    tag2: feedback.tag2,
    endpoint,
    feedbackURI,
    feedbackHash: feedback.feedbackHash,
  });
  if (ctx.reporter && ctx.owner && getAddress(ctx.reporter) === getAddress(ctx.owner)) {
    return finish("blocked_self_feedback", { feedback, file, tx, error: "the Reputation Registry rejects feedback from the agent's owner: report from another account" });
  }
  return finish("dry_run", { feedback, file, tx });
}

/** The text the feedbackURI serves (and the feedbackHash commits to). */
export const feedbackFileText = (record: Pick<ReputationRecord, "file">): string | undefined => (record.file ? canonicalJson(record.file) : undefined);
