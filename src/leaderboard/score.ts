// Leaderboard scoring (PROPOSAL 6.16, N11): a pure function of an HCS timeline. Same messages -> same board, whatever order they arrive in.
//
// Method (also returned as Leaderboard.method):
//  - A take's messages are grouped by envelope.takeId, de-duplicated by content hash and ordered by (ts, content hash).
//  - Cost = sum over LEG_EXECUTED steps with status "settled" (one per stepId) of the USD value of their `out:<asset>` receipt amounts.
//  - Proceeds = sum over TRIM and EXIT messages of the USD value of their `in:<asset>` receipt amounts (body.amounts).
//  - USD value of an amount = base units / 10^decimals x price, with price 1 for stable assets and PriceBook.usd for the rest. Everything is
//    integer micro-USD (bigint floor), so sums are exact. An asset with no price makes the take "unpriced": excluded, never guessed.
//  - A take is closed when an EXIT with status "closed" exists; realized P&L = proceeds - cost, return = P&L / cost, win = P&L > 0.
//    Takes without such an EXIT are open: counted, but they have no realized P&L and do not enter win rate or totals.
//  - A take with a tampered message (recorded hash differs from the recomputed one), a failed/missing transaction (mirror cross-check) or
//    unpriced / missing receipt amounts is excluded with its reasons.
//  - Author = X handle (origin or post lookup), else X user id, else the post id, else the app user. Agent = every scored take. The Skeptic's
//    fade (SKEPTIC_REVIEW phase fade_opened) is a paper position on the other side of a take: its return is minus the faded take's return
//    (floored at -100%), applied to the fade's amountUsd, once that take is closed.
//  - Worst drawdown = largest fall of cumulative realized P&L, closed takes in close order.
import { verifyHashes } from "../hcs/envelope.js";
import { hashJson } from "../lib/hash.js";
import type { HcsEnvelope } from "../shared/schemas.js";
import type {
  ComputeOptions,
  ConvictionTrajectory,
  Leaderboard,
  PriceBook,
  Standing,
  TakeOrigin,
  TakeScore,
  TimelineData,
  TimelineMessage,
  TxStatus,
} from "./types.js";

export const LEADERBOARD_METHOD =
  "Realized P&L in USD at receipt amounts: cost = out-amounts of settled LEG_EXECUTED steps, proceeds = in-amounts of TRIM/EXIT, valued at 1 USD for stable assets and the price book otherwise (integer micro-USD); a take is closed by an EXIT with status closed; takes with tampered messages, failed transactions or unpriced amounts are excluded.";

const rate = (x: number): number => Math.round(x * 1e6) / 1e6;
const usd = (micros: number): number => micros / 1e6;
const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** USD micros of the `side` amounts of a receipt, or undefined when any asset cannot be priced. No amounts -> 0. */
export function valueMicros(amounts: unknown, side: "in" | "out", book: PriceBook): bigint | undefined {
  let total = 0n;
  for (const [key, raw] of Object.entries(asRecord(amounts))) {
    if (!key.startsWith(`${side}:`)) continue;
    const asset = key.slice(side.length + 1);
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
    const decimals = book.decimals[asset];
    if (decimals === undefined) return undefined;
    let priceMicros: bigint;
    if (book.stable.includes(asset)) priceMicros = 1_000_000n;
    else {
      const p = book.usd?.[asset];
      if (p === undefined || !Number.isFinite(p) || p < 0) return undefined;
      priceMicros = BigInt(Math.round(p * 1e6));
    }
    total += (BigInt(raw) * priceMicros) / 10n ** BigInt(decimals);
  }
  return total;
}

interface Msg {
  env: HcsEnvelope;
  ts: number;
  contentHash: string;
  topicId: string;
  seq: number;
  dryRun: boolean;
  recordedHash?: string;
}

const byTime = (a: Msg, b: Msg): number => a.ts - b.ts || (a.contentHash < b.contentHash ? -1 : a.contentHash > b.contentHash ? 1 : 0);

function toMsgs(messages: readonly TimelineMessage[]): Msg[] {
  const seen = new Set<string>();
  const out: Msg[] = [];
  for (const m of messages) {
    const key = `${m.topicId}#${m.seq}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ env: m.envelope, ts: Date.parse(m.envelope.ts), contentHash: hashJson(m.envelope), topicId: m.topicId, seq: m.seq, dryRun: m.dryRun, ...(m.hash ? { recordedHash: m.hash } : {}) });
  }
  return out;
}

/** Two copies of the same content (a republish, or the same message from two sources) count once. */
function dedupeContent(msgs: Msg[]): Msg[] {
  const seen = new Set<string>();
  return msgs.filter((m) => (seen.has(m.contentHash) ? false : (seen.add(m.contentHash), true)));
}

export function authorOf(takeId: string, postId: string | undefined, origins: Record<string, TakeOrigin>, handles: Record<string, string>): string {
  const origin = origins[takeId];
  const post = origin?.postId ?? postId;
  const handle = origin?.handle ?? (post ? handles[post] : undefined);
  if (handle) return `@${handle.replace(/^@/, "").toLowerCase()}`;
  if (origin?.xUserId) return `x:${origin.xUserId}`;
  if (post) return `post:${post}`;
  if (origin?.userId) return `app:${origin.userId}`;
  return "unattributed";
}

function txIdsOf(msgs: readonly Msg[]): string[] {
  const ids = new Set<string>();
  for (const m of msgs) {
    if (m.dryRun) continue;
    const body = asRecord(m.env.body);
    if (m.env.type === "LEG_EXECUTED" && body.status === "settled" && str(body.txId)) ids.add(body.txId as string);
    if (m.env.type === "EXIT" || m.env.type === "TRIM") for (const t of Array.isArray(body.txIds) ? body.txIds : []) if (str(t)) ids.add(t as string);
  }
  return [...ids].sort();
}

function scoreTake(takeId: string, all: Msg[], data: TimelineData, options: ComputeOptions): TakeScore {
  const msgs = dedupeContent([...all].sort(byTime));
  const reasons: string[] = [];
  const book = options.prices;

  // Verification: recorded hash, hashed objects, transactions.
  if (msgs.some((m) => m.recordedHash !== undefined && m.recordedHash !== m.contentHash)) reasons.push("hash_mismatch");
  const objects = data.objects?.[takeId];
  if (objects) {
    for (const m of msgs) {
      for (const [name, candidates] of Object.entries(objects)) {
        if (m.env.hashes?.[name] === undefined) continue;
        if (!candidates.some((obj) => verifyHashes(m.env, { [name]: obj }).ok)) reasons.push(`object_mismatch:${name}`);
      }
    }
  }
  for (const txId of txIdsOf(msgs)) {
    const status: TxStatus | undefined = data.txStatus?.[txId];
    if (status === "failed" || status === "missing") reasons.push(`tx_${status}:${txId}`);
  }

  // Cost: settled legs, one per step.
  const steps = new Map<string, Msg>();
  for (const m of msgs) {
    const body = asRecord(m.env.body);
    if (m.env.type === "LEG_EXECUTED" && body.status === "settled") steps.set(str(body.stepId) ?? m.contentHash, m);
  }
  let cost = 0n;
  let costKnown = true;
  for (const m of steps.values()) {
    const v = valueMicros(asRecord(m.env.body).amounts, "out", book);
    if (v === undefined) costKnown = false;
    else cost += v;
  }

  const exit = msgs.find((m) => m.env.type === "EXIT" && (asRecord(m.env.body).status ?? "closed") === "closed");
  const trims = msgs.filter((m) => m.env.type === "TRIM");
  let proceeds = 0n;
  let proceedsKnown = true;
  for (const m of [...trims, ...(exit ? [exit] : [])]) {
    const amounts = asRecord(m.env.body).amounts;
    if (amounts === undefined) {
      proceedsKnown = false;
      continue;
    }
    const v = valueMicros(amounts, "in", book);
    if (v === undefined) proceedsKnown = false;
    else proceeds += v;
  }

  // Facts that do not depend on pricing.
  const postId = msgs.map((m) => m.env.refs?.post).find((p): p is string => typeof p === "string");
  const opened = msgs.find((m) => m.env.type === "TAKE_OPENED") ?? [...steps.values()][0] ?? msgs[0];
  const openedAtMs = opened ? opened.ts : undefined;
  const convictionMsgs = msgs.filter((m) => m.env.type === "CONVICTION");
  let conviction: ConvictionTrajectory | null = null;
  const points = convictionMsgs.flatMap((m) => {
    const v = num(asRecord(m.env.body).value);
    return v === undefined ? [] : [{ ts: m.env.ts, value: v }];
  });
  if (points.length > 0) {
    const first = asRecord(convictionMsgs[0]!.env.body);
    conviction = {
      start: num(first.previous) ?? points[0]!.value,
      end: points[points.length - 1]!.value,
      min: Math.min(...points.map((p) => p.value)),
      max: Math.max(...points.map((p) => p.value)),
      points,
    };
  }

  const exitBody = exit ? asRecord(exit.env.body) : {};
  let state: TakeScore["state"] = exit ? "closed" : "open";
  if (steps.size === 0) reasons.push("no_settled_leg");
  if (!costKnown) reasons.push("cost_unpriced");
  if (exit && !proceedsKnown) reasons.push(trims.some((t) => asRecord(t.env.body).amounts === undefined) || asRecord(exitBody).amounts === undefined ? "proceeds_missing" : "proceeds_unpriced");
  if (reasons.length > 0) state = "excluded";

  const closed = state === "closed";
  const pnl = closed ? proceeds - cost : undefined;
  const ret = closed && cost > 0n ? rate(Number(proceeds - cost) / Number(cost)) : undefined;
  if (closed && cost === 0n) {
    state = "excluded";
    reasons.push("zero_cost");
  }
  const scored = state === "closed";
  const closedAtMs = exit?.ts;

  return {
    takeId,
    state,
    reasons: [...new Set(reasons)].sort(),
    authorId: authorOf(takeId, postId, data.origins ?? {}, data.handles ?? {}),
    postId: postId ?? data.origins?.[takeId]?.postId ?? null,
    dryRun: msgs.some((m) => m.dryRun),
    openedAt: openedAtMs !== undefined && Number.isFinite(openedAtMs) ? new Date(openedAtMs).toISOString() : null,
    closedAt: closedAtMs !== undefined && Number.isFinite(closedAtMs) ? new Date(closedAtMs).toISOString() : null,
    durationSec: scored && openedAtMs !== undefined && closedAtMs !== undefined ? Math.max(0, Math.round((closedAtMs - openedAtMs) / 1000)) : null,
    costMicros: state === "excluded" ? null : Number(cost),
    proceedsMicros: scored ? Number(proceeds) : null,
    pnlMicros: scored && pnl !== undefined ? Number(pnl) : null,
    costUsd: state === "excluded" ? null : usd(Number(cost)),
    pnlUsd: scored && pnl !== undefined ? usd(Number(pnl)) : null,
    returnPct: scored && ret !== undefined ? ret : null,
    win: scored && pnl !== undefined ? pnl > 0n : null,
    killReason: scored ? str(exitBody.reason) ?? null : null,
    exitSource: scored ? str(exitBody.source) ?? null : null,
    trims: trims.length,
    conviction,
    messages: msgs.length,
  };
}

/** One closed, scored position of a standing (a take, or a Skeptic fade). */
interface Position {
  id: string;
  pnlMicros: number;
  costMicros: number;
  returnPct: number;
  closedAtMs: number;
}

function standing(id: string, kind: Standing["kind"], label: string | null, open: string[], closed: Position[]): Standing {
  const ordered = [...closed].sort((a, b) => a.closedAtMs - b.closedAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const totalPnl = ordered.reduce((s, p) => s + p.pnlMicros, 0);
  const totalCost = ordered.reduce((s, p) => s + p.costMicros, 0);
  let cum = 0;
  let peak = 0;
  let drawdown = 0;
  for (const p of ordered) {
    cum += p.pnlMicros;
    peak = Math.max(peak, cum);
    drawdown = Math.max(drawdown, peak - cum);
  }
  const wins = ordered.filter((p) => p.pnlMicros > 0).length;
  return {
    id,
    kind,
    label,
    takes: ordered.length + open.length,
    closed: ordered.length,
    open: open.length,
    wins,
    losses: ordered.length - wins,
    winRate: ordered.length > 0 ? rate(wins / ordered.length) : null,
    totalPnlMicros: totalPnl,
    totalCostMicros: totalCost,
    totalPnlUsd: usd(totalPnl),
    totalPnlPct: totalCost > 0 ? rate(totalPnl / totalCost) : null,
    avgPnlPct: ordered.length > 0 ? rate(ordered.reduce((s, p) => s + p.returnPct, 0) / ordered.length) : null,
    worstTakePct: ordered.length > 0 ? Math.min(...ordered.map((p) => p.returnPct)) : null,
    worstDrawdownUsd: usd(drawdown),
    worstDrawdownPct: totalCost > 0 ? rate(drawdown / totalCost) : null,
    takeIds: [...ordered.map((p) => p.id), ...open].sort(),
  };
}

const rank = (a: Standing, b: Standing): number => {
  const pa = a.totalPnlPct ?? Number.NEGATIVE_INFINITY;
  const pb = b.totalPnlPct ?? Number.NEGATIVE_INFINITY;
  return pb - pa || b.closed - a.closed || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
};

function positionOf(t: TakeScore): Position {
  return { id: t.takeId, pnlMicros: t.pnlMicros!, costMicros: t.costMicros!, returnPct: t.returnPct!, closedAtMs: Date.parse(t.closedAt!) };
}

export function computeLeaderboard(data: TimelineData, options: ComputeOptions): Leaderboard {
  const msgs = toMsgs(data.messages);
  const byTake = new Map<string, Msg[]>();
  const fades = new Map<string, Msg>();
  for (const m of msgs) {
    const body = asRecord(m.env.body);
    if (m.env.type === "SKEPTIC_REVIEW" && body.phase === "fade_opened" && str(body.fadeId) && str(body.takeId)) {
      const key = body.fadeId as string;
      const prev = fades.get(key);
      if (!prev || byTime(m, prev) < 0) fades.set(key, m);
    }
    if (!m.env.takeId) continue;
    const list = byTake.get(m.env.takeId) ?? [];
    list.push(m);
    byTake.set(m.env.takeId, list);
  }

  const takes = [...byTake.keys()].sort().map((id) => scoreTake(id, byTake.get(id)!, data, options));
  const scored = takes.filter((t) => t.state !== "excluded");

  // Authors.
  const authorIds = [...new Set(scored.map((t) => t.authorId))].sort();
  const authors = authorIds.map((id) => {
    const mine = scored.filter((t) => t.authorId === id);
    return standing(id, "author", null, mine.filter((t) => t.state === "open").map((t) => t.takeId), mine.filter((t) => t.state === "closed").map(positionOf));
  });

  // Agents: the agent itself and, when a fade was recorded, the Skeptic identity (one standing per identity).
  const agents: Standing[] = [
    standing("agent", "agent", options.agentId ?? null, scored.filter((t) => t.state === "open").map((t) => t.takeId), scored.filter((t) => t.state === "closed").map(positionOf)),
  ];
  const byTakeId = new Map(takes.map((t) => [t.takeId, t]));
  const fadeGroups = new Map<string, { open: string[]; closed: Position[] }>();
  let unscoredFades = 0;
  for (const [fadeId, m] of [...fades.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const body = asRecord(m.env.body);
    const target = byTakeId.get(body.takeId as string);
    const amount = num(body.amountUsd);
    if (!target || target.state === "excluded" || amount === undefined || amount <= 0) {
      unscoredFades++;
      continue;
    }
    const identity = `skeptic:${str(body.identity) ?? "unregistered"}`;
    const group = fadeGroups.get(identity) ?? { open: [], closed: [] };
    fadeGroups.set(identity, group);
    if (target.state === "open") group.open.push(fadeId);
    else {
      const returnPct = Math.max(-1, rate(-target.returnPct!));
      const costMicros = Math.round(amount * 1e6);
      group.closed.push({ id: fadeId, pnlMicros: Math.round(costMicros * returnPct), costMicros, returnPct, closedAtMs: Date.parse(target.closedAt!) });
    }
  }
  for (const [identity, group] of [...fadeGroups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    agents.push(standing(identity, "skeptic", identity.slice("skeptic:".length), group.open, group.closed));
  }

  const inputs = {
    messages: msgs.map((m) => m.contentHash).sort(),
    prices: options.prices,
    origins: data.origins ?? {},
    handles: data.handles ?? {},
    txStatus: data.txStatus ?? {},
    network: options.network,
  };
  const board: Omit<Leaderboard, "hash"> = {
    version: 1,
    network: options.network,
    source: options.source,
    method: LEADERBOARD_METHOD,
    counts: {
      messages: msgs.length,
      takes: takes.length,
      closed: takes.filter((t) => t.state === "closed").length,
      open: takes.filter((t) => t.state === "open").length,
      excluded: takes.filter((t) => t.state === "excluded").length,
      dryRunTakes: takes.filter((t) => t.dryRun).length,
      fades: fades.size,
      unscoredFades,
    },
    authors: authors.sort(rank),
    agents: agents.sort(rank),
    takes,
    inputsHash: hashJson(inputs),
  };
  return { ...board, hash: hashJson(board) };
}
