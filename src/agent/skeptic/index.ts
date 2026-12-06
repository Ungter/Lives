// Skeptic agent (N6, PROPOSAL 6.15): a devil's advocate that attacks each proposal between plan and confirm.
//   reviewTake        one pass: objections from a separate prompt + code-side checks
//   runReview         pass -> Proposer response -> ONE bounded revision round -> deterministic verdict
//   createSkeptic     the SkepticPort the take service uses: review + (graph, fade) side effects
// Consequences (verdict.ts): high wrong_sign_leg / missing_kill_condition blocks; medium needs owner confirmation; low is a note.
import type { Db } from "../../db/client.js";
import { createLogger, type Logger } from "../../lib/log.js";
import type { AgentTool, Clock, GraphEvents, HcsPublisher, LlmClient, PriceSource } from "../../shared/ports.js";
import type { MarketSnapshot, PricePair, Thesis } from "../../shared/schemas.js";
import { createMemoryFadeStore, openFade, type FadeStore, type SkepticIdentity } from "./fade.js";
import { recordReviewGraph } from "./record.js";
import { runReview, type ReviseFn, type SkepticRun } from "./review.js";
import type { ReviewTakeInput } from "./schema.js";

export * from "./schema.js";
export { verdictOf, codeObjections, isBlocking, hasHighSeverity, BLOCKING_KINDS, type Verdict } from "./verdict.js";
export { reviewTake, respondToObjections, runReview, objectionsToFix, buildReview, unavailableReview, sameObjection, type ReviseFn, type SkepticDeps, type SkepticRun, type ReviewTakeResult } from "./review.js";
export { objectionMemories, SKEPTIC_NOTE, SKEPTIC_SYSTEM, PROPOSER_SYSTEM, skepticPrompt, proposerPrompt } from "./prompt.js";
export { skepticReviewEnvelope, reviewGraphOps, recordReviewGraph } from "./record.js";
export { invertThesis, openFade, fadeIdFor, createMemoryFadeStore, createPgFadeStore, type FadeRecord, type FadeStore, type SkepticIdentity } from "./fade.js";

export interface SkepticPort {
  /** Review with Proposer response and at most one revision round. Never throws (a failure becomes an owner-confirmation objection). */
  review(input: ReviewTakeInput, revise?: ReviseFn): Promise<SkepticRun>;
  /** Side effects once the review is stored on the take: evidence-graph nodes and the optional paper fade. Never throws. */
  afterReview(ctx: { userId: string; take: ReviewTakeInput["take"]; run: SkepticRun }): Promise<{ fadeId?: string }>;
}

export interface CreateSkepticOptions {
  llm: LlmClient;
  clock?: Clock;
  logger?: Logger;
  /** Evidence graph target; without it the graph step is skipped. */
  db?: Db;
  events?: GraphEvents;
  /** Prices for the market snapshot the Skeptic sees (best effort). */
  prices?: PriceSource;
  /** Research tools the Skeptic may call to check current facts (src/agent/tools). */
  tools?: readonly AgentTool[];
  /** SKEPTIC_FADE=1 (needs `hcs`). */
  fade?: boolean;
  fadeStore?: FadeStore;
  hcs?: HcsPublisher;
  /** SKEPTIC_HCS_TOPIC_ID. */
  topicId?: string;
  /** ERC-8004 identity hook (lane X, N5). */
  identity?: SkepticIdentity;
}

async function snapshotFor(prices: PriceSource, thesis: Thesis, clock: Clock | undefined): Promise<MarketSnapshot | undefined> {
  const assets = [...new Set(thesis.exposures.flatMap((e) => e.assets))].slice(0, 8);
  const settled = await Promise.allSettled(assets.map((a) => prices.latest(`${a}/USD` as PricePair)));
  const out: MarketSnapshot = { prices: {}, change24hPct: {}, liquidityUsd: {}, ...(clock ? { asOf: new Date(clock.now()).toISOString() } : {}) };
  for (const r of settled) if (r.status === "fulfilled") out.prices[r.value.pair] = r.value;
  return Object.keys(out.prices).length > 0 ? out : undefined;
}

export function createSkeptic(options: CreateSkepticOptions): SkepticPort {
  const logger = options.logger ?? createLogger("skeptic");
  const fadeStore = options.fade ? (options.fadeStore ?? createMemoryFadeStore()) : undefined;
  const snapshots = new Map<string, MarketSnapshot | undefined>();
  return {
    async review(input, revise) {
      let snapshot = input.snapshot;
      if (!snapshot && options.prices) snapshot = await snapshotFor(options.prices, input.thesis, options.clock).catch(() => undefined);
      snapshots.set(input.take.id, snapshot);
      return runReview(
        { ...input, ...(snapshot ? { snapshot } : {}) },
        { llm: options.llm, ...(options.clock ? { clock: options.clock } : {}), logger, ...(options.tools?.length ? { tools: options.tools } : {}) },
        revise,
      );
    },

    async afterReview({ userId, take, run }) {
      const snapshot = snapshots.get(take.id);
      snapshots.delete(take.id);
      if (options.db) {
        await recordReviewGraph({ db: options.db, ...(options.events ? { events: options.events } : {}), ...(options.clock ? { now: new Date(options.clock.now()) } : {}) }, take.id, run.review).catch((err: unknown) =>
          logger.warn("skeptic graph record failed", { takeId: take.id, err: String(err) }),
        );
      }
      if (!fadeStore || !options.hcs) return {};
      try {
        const fade = await openFade(
          {
            store: fadeStore,
            hcs: options.hcs,
            ...(options.topicId ? { topicId: options.topicId } : {}),
            ...(options.identity !== undefined ? { identity: options.identity } : {}),
            ...(options.clock ? { clock: options.clock } : {}),
            logger,
          },
          { userId, take, thesis: run.proposal.thesis, review: run.review, ...(snapshot ? { snapshot } : {}) },
        );
        return fade ? { fadeId: fade.id } : {};
      } catch (err) {
        logger.warn("skeptic fade failed", { takeId: take.id, err: String(err) });
        return {};
      }
    },
  };
}
