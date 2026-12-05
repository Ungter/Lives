// Reply texts of the X bot. Short, plain, no URLs (the app links to HashScan), no model output: everything below is a template filled
// with ids, numbers and catalog symbols. Free text that appears in a reply (a rejection reason, an exit reason) is length-bounded by cleanReply.
import type { TakeView } from "../api/service.js";
import { USAGE } from "./grammar.js";
import { shortId, usd } from "./text.js";

export const MSG = {
  unbound: "I can't trade for this account yet. Bind your X handle and your wallet in the Living Takes app (Settings, Bind X), then mention me again.",
  noReference: "Reply to, or quote, the post you want a view on, then say: in 50",
  emptyReference: "That post has no text I can read. Try another one.",
  selfReference: "I can't build a take from my own post.",
  fadeUnavailable: "Fade is not available right now.",
  trimUnavailable: "Trim is not available right now.",
  noTake: "I couldn't find a take to act on. Mention me with status to list yours in the app.",
  usage: USAGE,
} as const;

export function badCommand(message: string): string {
  return `${message}. ${USAGE}`;
}

export function unknownAsset(asset: string, known: readonly string[]): string {
  return `${asset} is not in my catalog. Try one of: ${known.slice(0, 8).join(", ")}.`;
}

export function notFound(ref: string): string {
  return `I couldn't find take ${ref}. Use the 0x id from my earlier replies.`;
}

const dryNote = (dry: boolean): string => (dry ? " (dry run)" : "");

/** "long HBAR, SAUCE for $50" */
export function summarizeTake(view: Pick<TakeView, "thesis" | "legs" | "amountUsd">): string {
  const assets = [...new Set(view.legs.map((l) => l.asset))].slice(0, 4);
  const what = [view.thesis?.direction, assets.join(", ")].filter((s) => s && s.length > 0).join(" ");
  return `${what.length > 0 ? `${what} for ` : ""}${usd(view.amountUsd)}`;
}

export interface OpenDescription {
  text: string;
  /** The reply already tells the user the take is open: the TAKE_OPENED thread follow-up is redundant. */
  opened: boolean;
}

/** Objection kinds are an enum, so they are safe to quote; the model's free-text details never reach a reply. */
function skepticKinds(objections: readonly { kind: string }[]): string {
  const kinds = [...new Set(objections.map((o) => o.kind.replace(/_/g, " ")))].slice(0, 3);
  return kinds.length > 0 ? ` (${kinds.join(", ")})` : "";
}

/**
 * The Skeptic's hold on a draft take (N6): blocked takes cannot run until revised; needs_confirmation asks the owner to reply `confirm`.
 * Undefined when the take is not held (no review, clear, note, or already acknowledged).
 */
export function skepticHold(view: Pick<TakeView, "id" | "thesis" | "legs" | "amountUsd" | "skeptic">): string | undefined {
  const review = view.skeptic;
  if (!review || review.confirmedAt) return undefined;
  const id = shortId(view.id);
  if (review.status === "blocked") {
    return `Take ${id}, ${summarizeTake(view)}, was blocked by my risk review${skepticKinds(review.blocking)}. It has to be revised in the app before it can run.`;
  }
  if (review.status === "needs_confirmation") {
    const why = review.unavailable ? " (the review could not run)" : skepticKinds(review.confirmation);
    return `Take ${id}, ${summarizeTake(view)}, has open objections from my risk review${why}. Reply confirm ${id} to run it anyway, or exit ${id} to drop it.`;
  }
  return undefined;
}

/** What to say about a take after `in` / `fade` / `if` ran (or was found already run: retried mentions). */
export function describeOpen(view: TakeView, options: { dryRun: boolean; error?: string }): OpenDescription {
  const id = shortId(view.id);
  const dry = dryNote(options.dryRun);
  if (view.status === "rejected") {
    return { text: `I couldn't open ${id}: ${view.rejectedReason ?? options.error ?? "rejected"}.`, opened: false };
  }
  if (view.status === "draft") {
    if (view.questions.length > 0) return { text: `I need a clearer thesis for ${id}: ${view.questions[0]} Answer it in the app.`, opened: false };
    const held = skepticHold(view);
    if (held) return { text: held, opened: false };
    if (view.approval === "awaiting_approval") return { text: `Take ${id}, ${summarizeTake(view)}, needs your approval in the app before it runs.`, opened: false };
    return { text: `Take ${id}, ${summarizeTake(view)}, is ready but did not start${options.error ? `: ${options.error}` : ""}.`, opened: false };
  }
  if (view.status === "armed") {
    const c = view.condition;
    const when = c ? ` when ${c.pair} ${c.op} ${c.level}` : "";
    return { text: `Armed ${id}: ${summarizeTake(view)}${when}${dry}.`, opened: false };
  }
  if (view.status === "open" || view.status === "partial") {
    return { text: `${view.status === "partial" ? "Partly opened" : "Opened"} ${id}: ${summarizeTake(view)}${dry}. Say status or exit any time.`, opened: true };
  }
  return { text: `Take ${id} is ${view.status}.`, opened: false };
}

export function describeStatus(view: TakeView, dryRun: boolean): string {
  const id = shortId(view.id);
  const pnl = view.pnlUsd === undefined ? "" : `, pnl ${view.pnlUsd >= 0 ? "+" : ""}${usd(view.pnlUsd)}`;
  const state = view.displayStatus === view.status ? view.status : view.displayStatus;
  return `${id}: ${state}, ${summarizeTake(view)}${pnl}${dryNote(dryRun)}.`;
}

export function describeExit(view: TakeView, dryRun: boolean): string {
  const id = shortId(view.id);
  if (view.status === "closed" || view.status === "rejected") return `Exited ${id}${dryNote(dryRun)}. Status: ${view.displayStatus}.`;
  return `Exit of ${id} submitted${dryNote(dryRun)}. Status: ${view.displayStatus}.`;
}

export function describeTrim(takeId: string, pct: number, dryRun: boolean): string {
  return `Trimmed ${pct}% of ${shortId(takeId)}${dryNote(dryRun)}.`;
}

/** Marker that tags exits and trims asked for through X; their thread follow-up is skipped because the command reply already said it. */
export const X_ORIGIN_MARK = "via X (post ";

export const xReason = (verb: "exit" | "trim", postId: string): string => `owner ${verb} ${X_ORIGIN_MARK}${postId})`;
