// The X bot (PROPOSAL 6.1, N1): polls mentions, parses the command with the deterministic grammar, acts for the BOUND user through the
// existing take service / executor, and replies in the thread. Thread follow-ups (TAKE_OPENED / TRIM / EXIT / POSTMORTEM) come from
// the hcs_messages index.
//
// Guarantees:
//   - exactly-once trading: the mention post id is the idempotency key (unique `mentions` row held FOR UPDATE while processing), the take
//     id derives from it (takeSeedForPost), and a retried mention finds its take instead of composing a second one;
//   - at-most-once replies: every reply claims a unique key before it is sent;
//   - nothing is posted unless LIVE_TX=1 AND X_POSTING_ENABLED=1 (and a user token exists); otherwise the would-be reply is logged;
//   - the model only ever sees the cleaned content of the referenced post. Amount, command, take and user come from code.
import { ApiError } from "../api/errors.js";
import type { TakeService } from "../api/service.js";
import type { TakeRepo } from "../api/repo.js";
import { armConditionalTake } from "../conditional/arm.js";
import { findAsset } from "../catalog/index.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { hashJson } from "../lib/hash.js";
import { systemClock } from "../lib/clock.js";
import { createLogger, type Logger } from "../lib/log.js";
import { makeTakeId, takeSeedForPost } from "../shared/ids.js";
import type { Clock, HcsPublisher, Stoppable } from "../shared/ports.js";
import type { Catalog, ExecutionReport } from "../shared/schemas.js";
import { compareIds, X_COST_USD, XApiError, XRateLimitError, type XClient, type XPost } from "./client.js";
import { formatCommand, parseCommand, type XCommand } from "./grammar.js";
import {
  MSG,
  badCommand,
  describeExit,
  describeOpen,
  describeStatus,
  describeTrim,
  notFound,
  skepticHold,
  summarizeTake,
  unknownAsset,
  xReason,
  X_ORIGIN_MARK,
} from "./messages.js";
import type { FollowUpEvent, MentionResult, XbotStore } from "./store.js";
import { cleanPostText, cleanReply, resolveByPrefix, shortId } from "./text.js";

const DAY_MS = 86_400_000;
const MAX_PAGES = 5;
const MAX_ATTEMPTS = 3;
const FOLLOW_UP_BATCH = 50;

export interface XbotDeps {
  store: XbotStore;
  x: Pick<XClient, "getMentions" | "getPost" | "reply" | "canPost">;
  service: TakeService;
  /** Service whose thesis compiler takes the other side of the post (compileThesis `fade: true`). Without it `fade` is refused. */
  fadeService?: TakeService;
  repo: Pick<TakeRepo, "getTake">;
  trimTake?: (takeId: string, pct: number, reason: string, requestId: string) => Promise<ExecutionReport>;
  hcs?: HcsPublisher;
  catalog: Catalog;
  /** The bot's own X user id: mentions are polled for it and its own posts are skipped. */
  botUserId: string;
  /** LIVE_TX. Posting needs this AND `postingEnabled`; without either the reply is only logged. */
  liveTx: boolean;
  /** X_POSTING_ENABLED. */
  postingEnabled: boolean;
  clock?: Clock;
  logger?: Logger;
  pollMs?: number;
  /** Mentions older than this are ignored (a bot that was down must not trade on day-old commands). Default 30 minutes. */
  maxMentionAgeMs?: number;
  /** Stops reading and posting once this much was spent on the X API in 24 h. Default $5. */
  dailyBudgetUsd?: number;
}

export interface PollSummary {
  fetched: number;
  processed: number;
  duplicates: number;
  ignored: number;
  unbound: number;
  invalid: number;
  failed: number;
}

export interface XBot {
  /** One poll of the mentions timeline: process every new mention, oldest first. Throws on transient X errors after saving the cursor. */
  pollOnce(): Promise<PollSummary>;
  /** Replies in the original thread for new TAKE_OPENED / TRIM / EXIT / POSTMORTEM events of X takes. Returns the number of events handled. */
  pollFollowUps(): Promise<number>;
  /** Processes one mention (exposed for tests and the CLI). */
  processMention(mention: XPost, context?: { posts?: ReadonlyMap<string, XPost> }): Promise<{ duplicate: boolean; status: string }>;
  start(): Stoppable;
}

const emptySummary = (): PollSummary => ({ fetched: 0, processed: 0, duplicates: 0, ignored: 0, unbound: 0, invalid: 0, failed: 0 });

export function createXBot(deps: XbotDeps): XBot {
  const { store, x, service, repo } = deps;
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger("xbot");
  const pollMs = deps.pollMs ?? 60_000;
  const maxAge = deps.maxMentionAgeMs ?? 30 * 60_000;
  const dailyBudget = deps.dailyBudgetUsd ?? 5;
  const dryRun = !deps.liveTx;
  const attempts = new Map<string, number>();

  const budgetOk = async (): Promise<boolean> => (await store.spentSince(clock.now() - DAY_MS)) < dailyBudget;

  // --- replies -----------------------------------------------------------------------------------------------------------------

  interface Say {
    key: string;
    kind: string;
    text: string;
    inReplyTo: string;
    mentionPostId?: string;
    takeId?: string;
  }

  /** Claims the key, then posts (or logs, in dry-run) one reply and records an X_REPLY envelope. Returns false when the key was taken. */
  async function say(r: Say): Promise<boolean> {
    const text = cleanReply(r.text);
    const textHash = hashJson(text);
    const claimed = await store.claimReply({
      key: r.key,
      kind: r.kind,
      inReplyTo: r.inReplyTo,
      textHash,
      ...(r.mentionPostId ? { mentionPostId: r.mentionPostId } : {}),
      ...(r.takeId ? { takeId: r.takeId } : {}),
    });
    if (!claimed) return false;

    let tweetId: string | undefined;
    const mayPost = deps.liveTx && deps.postingEnabled && x.canPost && (await budgetOk());
    if (mayPost) {
      try {
        tweetId = (await x.reply({ text, inReplyTo: r.inReplyTo })).id;
      } catch (err) {
        if (err instanceof XApiError && err.transient) {
          await store.releaseReply(r.key); // a later run tries again
          throw err;
        }
        logger.error("x reply failed", { key: r.key, err: err instanceof Error ? err.message : String(err) });
      }
    } else {
      logger.info("x reply (dry run, not posted)", { key: r.key, inReplyTo: r.inReplyTo, text, wouldCostUsd: X_COST_USD.reply });
    }
    const posted = tweetId !== undefined;
    await store.completeReply(r.key, { posted, dryRun: !posted, ...(tweetId ? { tweetId } : {}) });
    await publishReply({ ...r, text, textHash, posted, ...(tweetId ? { tweetId } : {}) });
    return true;
  }

  async function publishReply(r: Say & { textHash: string; posted: boolean; tweetId?: string }): Promise<void> {
    if (!deps.hcs) return;
    try {
      const topic = r.takeId ? (await repo.getTake(r.takeId))?.hcsTopic : undefined;
      await deps.hcs.publish(
        buildEnvelope({
          type: "X_REPLY",
          ...(r.takeId && topic ? { takeId: r.takeId } : {}),
          refs: { post: r.inReplyTo },
          body: {
            ...(r.tweetId ? { tweetId: r.tweetId } : {}),
            inReplyTo: r.inReplyTo,
            posted: r.posted,
            textHash: r.textHash,
            ...(r.takeId && !topic ? { takeId: r.takeId } : {}),
          },
          ts: clock.now(),
        }),
      );
    } catch (err) {
      logger.warn("X_REPLY envelope not published", { err: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Marks an event key as already told, without posting anything. */
  async function cover(key: string, takeId: string): Promise<void> {
    if (await store.claimReply({ key, kind: "covered", takeId })) await store.completeReply(key, { posted: false, dryRun: true });
  }

  // --- referenced post -----------------------------------------------------------------------------------------------------------

  type PostLookup = { post: XPost } | { reply: string };

  async function referencedPost(mention: XPost, posts: ReadonlyMap<string, XPost>): Promise<PostLookup> {
    const ref = mention.referenced.find((r) => r.type === "replied_to" || r.type === "quoted");
    if (!ref) return { reply: MSG.noReference };
    const post = posts.get(ref.id) ?? (await x.getPost(ref.id));
    if (!post) return { reply: MSG.noReference };
    if (post.authorId === deps.botUserId) return { reply: MSG.selfReference };
    if (cleanPostText(post.text).length < 3) return { reply: MSG.emptyReference };
    return { post };
  }

  // --- commands ------------------------------------------------------------------------------------------------------------------

  interface Ctx {
    mention: XPost;
    userId: string;
    posts: ReadonlyMap<string, XPost>;
  }

  const reply = (ctx: Ctx, text: string, takeId?: string): Promise<boolean> =>
    say({ key: `mention:${ctx.mention.id}`, kind: "command", text, inReplyTo: ctx.mention.id, mentionPostId: ctx.mention.id, ...(takeId ? { takeId } : {}) });

  async function viewOf(userId: string, takeId: string) {
    try {
      return await service.get(userId, takeId);
    } catch (err) {
      if (err instanceof ApiError && err.code === "not_found") return undefined;
      throw err;
    }
  }

  /** Finds the take a command refers to: the named one (id prefix) or the user's latest in the given states. */
  async function target(userId: string, ref: string | undefined, states: readonly string[] | "any"): Promise<{ id: string } | { error: string }> {
    const takes = await service.list(userId, { limit: 200 });
    if (ref) {
      const id = resolveByPrefix(ref, takes.map((t) => t.id));
      return id ? { id } : { error: notFound(ref) };
    }
    const hit = states === "any" ? takes[0] : takes.find((t) => states.includes(t.status) || (states.includes("draft") && t.displayStatus === "awaiting_approval"));
    return hit ? { id: hit.id } : { error: MSG.noTake };
  }

  async function open(ctx: Ctx, command: Extract<XCommand, { kind: "in" | "fade" | "if" }>): Promise<MentionResult> {
    const result = (status: MentionResult["status"], takeId?: string): MentionResult => ({ status, userId: ctx.userId, command: formatCommand(command), parsed: command, ...(takeId ? { takeId } : {}) });
    const svc = command.kind === "fade" ? deps.fadeService : service;
    if (!svc) {
      await reply(ctx, MSG.fadeUnavailable);
      return result("invalid");
    }
    if (command.kind === "if" && !findAsset(deps.catalog, command.asset)) {
      await reply(ctx, unknownAsset(command.asset, deps.catalog.assets.map((a) => a.id)));
      return result("invalid");
    }

    let text: string | undefined;
    if (command.kind !== "if") {
      const found = await referencedPost(ctx.mention, ctx.posts);
      if ("reply" in found) {
        await reply(ctx, found.reply);
        return result("invalid");
      }
      text = cleanPostText(found.post.text);
    } else {
      const found = await referencedPost(ctx.mention, ctx.posts);
      if ("post" in found) text = cleanPostText(found.post.text);
    }

    // The take id comes from the post: a retried mention finds the take it already created instead of composing a second one.
    const takeId = makeTakeId(takeSeedForPost(ctx.mention.id));
    let error: string | undefined;
    try {
      if (!(await repo.getTake(takeId))) {
        if (command.kind === "if") {
          await armConditionalTake(
            { service: svc, clock },
            { userId: ctx.userId, asset: command.asset, op: command.op, price: command.price, amountUsd: command.amountUsd, source: "x", postId: ctx.mention.id, ...(text ? { text } : {}) },
          );
        } else {
          await svc.compose(ctx.userId, { text: text as string, amountUsd: command.amountUsd }, { source: "x", postId: ctx.mention.id });
        }
      }
      const existing = await repo.getTake(takeId);
      if (existing && existing.status === "draft" && existing.thesis && existing.plan && existing.intake.questions.length === 0 && existing.intake.approval === "none") {
        await svc.confirm(ctx.userId, takeId);
      }
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      error = err.message;
    }

    const view = await viewOf(ctx.userId, takeId);
    if (!view) {
      await reply(ctx, `I couldn't open a take: ${error ?? "unknown error"}.`);
      return result("failed");
    }
    const described = describeOpen(view, { dryRun, ...(error ? { error } : {}) });
    await reply(ctx, described.text, takeId);
    // The reply already announced the opening: the TAKE_OPENED follow-up would repeat it.
    if (described.opened) await cover(`take:${takeId}:TAKE_OPENED`, takeId);
    return result("processed", takeId);
  }

  /** `confirm [take]`: the owner acknowledges the Skeptic's objections (N6) on a take held for it, which then runs through the normal confirm path. */
  async function confirmTake(ctx: Ctx, command: Extract<XCommand, { kind: "confirm" }>): Promise<MentionResult> {
    const result = (st: MentionResult["status"], takeId?: string): MentionResult => ({ status: st, userId: ctx.userId, command: formatCommand(command), parsed: command, ...(takeId ? { takeId } : {}) });
    const t = await target(ctx.userId, command.take, ["draft"]);
    if ("error" in t) {
      await reply(ctx, t.error);
      return result("invalid");
    }
    try {
      await service.confirm(ctx.userId, t.id, { acknowledgeSkeptic: true });
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      const held = await viewOf(ctx.userId, t.id);
      await reply(ctx, (held && skepticHold(held)) ?? `I couldn't confirm ${shortId(t.id)}: ${err.message}.`, t.id);
      return result("failed", t.id);
    }
    const view = await viewOf(ctx.userId, t.id);
    const described = view ? describeOpen(view, { dryRun }) : { text: `Confirmed ${shortId(t.id)}.`, opened: false };
    await reply(ctx, described.text, t.id);
    if (described.opened) await cover(`take:${t.id}:TAKE_OPENED`, t.id);
    return result("processed", t.id);
  }

  async function exit(ctx: Ctx, command: Extract<XCommand, { kind: "exit" }>): Promise<MentionResult> {
    const result = (status: MentionResult["status"], takeId?: string): MentionResult => ({ status, userId: ctx.userId, command: formatCommand(command), parsed: command, ...(takeId ? { takeId } : {}) });
    const t = await target(ctx.userId, command.take, ["open", "partial", "armed", "draft"]);
    if ("error" in t) {
      await reply(ctx, t.error);
      return result("invalid");
    }
    try {
      await service.exit(ctx.userId, t.id, xReason("exit", ctx.mention.id));
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      await reply(ctx, `I couldn't exit ${shortId(t.id)}: ${err.message}.`, t.id);
      return result("failed", t.id);
    }
    const view = await viewOf(ctx.userId, t.id);
    await reply(ctx, view ? describeExit(view, dryRun) : `Exit of ${shortId(t.id)} submitted.`, t.id);
    return result("processed", t.id);
  }

  async function status(ctx: Ctx, command: Extract<XCommand, { kind: "status" }>): Promise<MentionResult> {
    const result = (st: MentionResult["status"], takeId?: string): MentionResult => ({ status: st, userId: ctx.userId, command: formatCommand(command), parsed: command, ...(takeId ? { takeId } : {}) });
    const t = await target(ctx.userId, command.take, "any");
    if ("error" in t) {
      await reply(ctx, t.error);
      return result("invalid");
    }
    const view = await viewOf(ctx.userId, t.id);
    await reply(ctx, view ? describeStatus(view, dryRun) : notFound(command.take ?? shortId(t.id)), t.id);
    return result("processed", t.id);
  }

  async function trim(ctx: Ctx, command: Extract<XCommand, { kind: "trim" }>): Promise<MentionResult> {
    const result = (st: MentionResult["status"], takeId?: string): MentionResult => ({ status: st, userId: ctx.userId, command: formatCommand(command), parsed: command, ...(takeId ? { takeId } : {}) });
    if (!deps.trimTake) {
      await reply(ctx, MSG.trimUnavailable);
      return result("invalid");
    }
    const t = await target(ctx.userId, command.take, ["open", "partial"]);
    if ("error" in t) {
      await reply(ctx, t.error);
      return result("invalid");
    }
    try {
      // The post id is the request id: a retried mention trims once.
      await deps.trimTake(t.id, command.pct, xReason("trim", ctx.mention.id), `x:${ctx.mention.id}`);
    } catch (err) {
      await reply(ctx, `I couldn't trim ${shortId(t.id)}: ${err instanceof Error ? err.message : "failed"}.`, t.id);
      return result("failed", t.id);
    }
    await reply(ctx, describeTrim(t.id, command.pct, dryRun), t.id);
    return result("processed", t.id);
  }

  // --- one mention ---------------------------------------------------------------------------------------------------------------

  async function handle(mention: XPost, posts: ReadonlyMap<string, XPost>): Promise<MentionResult> {
    if (mention.createdAt && clock.now() - Date.parse(mention.createdAt) > maxAge) {
      logger.info("stale mention ignored", { postId: mention.id });
      return { status: "ignored" };
    }
    const parsed = parseCommand(mention.text);
    if (!parsed.ok) {
      if (!parsed.attempted || !mention.authorId) return { status: "ignored" };
      await say({ key: `mention:${mention.id}`, kind: "usage", text: badCommand(parsed.message), inReplyTo: mention.id, mentionPostId: mention.id });
      return { status: "invalid", command: mention.text.slice(0, 120) };
    }
    const command = parsed.command;
    if (!mention.authorId) return { status: "ignored" };

    const bound = await store.findBoundUser(mention.authorId);
    if (!bound) {
      // One instruction a day per handle: an unbound account cannot make the bot spend on replies.
      const day = new Date(clock.now()).toISOString().slice(0, 10);
      await say({ key: `unbound:${mention.authorId}:${day}`, kind: "unbound", text: MSG.unbound, inReplyTo: mention.id, mentionPostId: mention.id });
      return { status: "unbound", command: formatCommand(command), parsed: command };
    }

    const ctx: Ctx = { mention, userId: bound.userId, posts };
    switch (command.kind) {
      case "in":
      case "fade":
      case "if":
        return open(ctx, command);
      case "exit":
        return exit(ctx, command);
      case "status":
        return status(ctx, command);
      case "trim":
        return trim(ctx, command);
      case "confirm":
        return confirmTake(ctx, command);
    }
  }

  async function processMention(mention: XPost, context: { posts?: ReadonlyMap<string, XPost> } = {}): Promise<{ duplicate: boolean; status: string }> {
    const out = await store.withMention(mention.id, () => handle(mention, context.posts ?? new Map()));
    return { duplicate: out.duplicate, status: out.record.status };
  }

  // --- polling -------------------------------------------------------------------------------------------------------------------

  async function pollOnce(): Promise<PollSummary> {
    const summary = emptySummary();
    if (!(await budgetOk())) {
      logger.warn("x api daily budget reached; not polling mentions", { dailyBudgetUsd: dailyBudget });
      return summary;
    }
    let since = await store.getSinceId();
    const found = new Map<string, XPost>();
    const posts = new Map<string, XPost>();
    let token: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await x.getMentions({ userId: deps.botUserId, ...(since ? { sinceId: since } : {}), ...(token ? { paginationToken: token } : {}) });
      for (const m of res.mentions) found.set(m.id, m);
      for (const [id, p] of res.posts) posts.set(id, p);
      token = res.nextToken;
      if (!token) break;
    }
    const ordered = [...found.values()].sort((a, b) => compareIds(a.id, b.id));
    summary.fetched = ordered.length;

    let stop: unknown;
    for (const mention of ordered) {
      if (mention.authorId === deps.botUserId) {
        since = mention.id;
        await store.setSinceId(since);
        continue;
      }
      try {
        const out = await processMention(mention, { posts });
        if (out.duplicate) summary.duplicates += 1;
        else if (out.status === "ignored") summary.ignored += 1;
        else if (out.status === "unbound") summary.unbound += 1;
        else if (out.status === "invalid") summary.invalid += 1;
        else if (out.status === "failed") summary.failed += 1;
        else summary.processed += 1;
      } catch (err) {
        const n = (attempts.get(mention.id) ?? 0) + 1;
        attempts.set(mention.id, n);
        logger.error("mention processing failed", { postId: mention.id, attempt: n, err: err instanceof Error ? err.message : String(err) });
        if (n < MAX_ATTEMPTS) {
          stop = err;
          break; // keep order: later mentions wait; the cursor stays before this one
        }
        // A mention that keeps failing is parked so it cannot block the queue forever.
        await store.withMention(mention.id, async () => ({ status: "failed" }));
        summary.failed += 1;
      }
      since = mention.id;
      await store.setSinceId(since);
    }
    if (stop) throw stop;
    return summary;
  }

  function followUpText(e: FollowUpEvent, view: Awaited<ReturnType<typeof viewOf>>): string | undefined {
    const body = (e.envelope?.body ?? {}) as Record<string, unknown>;
    const id = shortId(e.takeId);
    const dry = e.dryRun ? " (dry run)" : "";
    const str = (k: string): string | undefined => (typeof body[k] === "string" ? (body[k] as string) : undefined);
    switch (e.type) {
      case "TAKE_OPENED":
        return view ? `Opened ${id}: ${summarizeTake(view)}${dry}. Say status or exit any time.` : `Opened ${id}${dry}.`;
      case "TRIM": {
        const reason = str("reason");
        if (reason?.includes(X_ORIGIN_MARK)) return undefined;
        const pct = typeof body.pct === "number" ? `${body.pct}% ` : "";
        return `Trimmed ${pct}of ${id}${reason ? `: ${reason}` : ""}${dry}.`;
      }
      case "EXIT": {
        const reason = str("reason");
        if (reason?.includes(X_ORIGIN_MARK)) return undefined;
        const source = str("source");
        return `Closed ${id}${source ? ` (${source})` : ""}${reason ? `: ${reason}` : ""}${dry}.`;
      }
      case "POSTMORTEM": {
        const summary = str("summary") ?? str("lesson");
        return summary ? `Post-mortem ${id}: ${summary}` : `Post-mortem for ${id} is ready in the app.`;
      }
    }
  }

  async function pollFollowUps(): Promise<number> {
    const cursor = await store.getHcsCursor();
    const events = await store.followUps(cursor, FOLLOW_UP_BATCH);
    let handled = 0;
    for (const e of events) {
      const view = await viewOf(e.userId, e.takeId);
      const text = followUpText(e, view);
      if (text) {
        const key = e.type === "TRIM" ? `hcs:${e.id}` : `take:${e.takeId}:${e.type}`;
        await say({ key, kind: e.type.toLowerCase(), text, inReplyTo: e.postId, takeId: e.takeId });
        handled += 1;
      }
      await store.setHcsCursor(e.id);
    }
    return handled;
  }

  return {
    pollOnce,
    pollFollowUps,
    processMention,
    start() {
      const controller = new AbortController();
      const { signal } = controller;
      const loop = (async () => {
        while (!signal.aborted) {
          let wait = pollMs;
          for (const step of [pollOnce, pollFollowUps] as const) {
            try {
              await step();
            } catch (err) {
              if (err instanceof XRateLimitError) wait = Math.min(Math.max(err.retryAtMs - clock.now(), pollMs), 15 * 60_000);
              logger.warn("xbot step failed", { step: step.name, err: err instanceof Error ? err.message : String(err) });
            }
          }
          try {
            await clock.sleep(wait, signal);
          } catch {
            break;
          }
        }
      })();
      return {
        async stop() {
          controller.abort();
          await loop;
        },
      };
    },
  };
}
