// Leaderboard service (N11): picks the timeline source, prices the receipts from the catalog, and scores. Read-only: no sends.
import type { Queryable } from "../db/client.js";
import { getCatalog } from "../catalog/index.js";
import { agentTopicFor, skepticTopicFor, type Env } from "../config/env.js";
import type { MirrorClient } from "../lib/mirror.js";
import type { Network } from "../shared/schemas.js";
import { computeLeaderboard } from "./score.js";
import { createLocalTimelineSource, createMirrorTimelineSource } from "./sources.js";
import type { Leaderboard, PriceBook, TimelineSource } from "./types.js";

export class LeaderboardConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeaderboardConfigError";
  }
}

export interface LeaderboardRequest {
  network?: Network;
  source?: "local" | "mirror";
  /** Mirror source: topics to read in addition to HCS_AGENT_TOPIC_ID and SKEPTIC_HCS_TOPIC_ID. */
  topics?: string[];
  /** Mirror source: cross-check transaction ids against the mirror node. */
  verifyTxs?: boolean;
}

export interface LeaderboardApi {
  compute(request?: LeaderboardRequest): Promise<Leaderboard>;
}

/** Decimals and stable assets from the catalog; `usd` prices every other asset the board should value. */
export function priceBookFor(network: Network, usd?: Record<string, number>): PriceBook {
  const assets = getCatalog(network).assets;
  return {
    decimals: Object.fromEntries(assets.map((a) => [a.id, a.decimals])),
    stable: assets.filter((a) => a.kind === "stable").map((a) => a.id).sort(),
    ...(usd ? { usd } : {}),
  };
}

export interface LeaderboardDeps {
  env: Env;
  network: Network;
  db?: Queryable;
  /** Mirror client for a network (default network: the API's own client). */
  mirrorFor: (network: Network) => MirrorClient;
  /** Fixed USD prices for non-stable assets (part of the board's inputs hash). */
  prices?: Record<string, number>;
  /** X post id -> handle. */
  handles?: Record<string, string>;
  agentId?: string;
  /** Test seam: replaces the source selection. */
  sourceFor?: (request: Required<Pick<LeaderboardRequest, "network" | "source">> & LeaderboardRequest) => TimelineSource;
}

/** Real (non-synthetic) take topics the local database knows: dry-run topics live far above any real entity number. */
async function knownTakeTopics(db: Queryable, network: Network): Promise<string[]> {
  const { rows } = await db.query<{ hcs_topic: string }>("SELECT DISTINCT hcs_topic FROM takes WHERE network = $1 AND hcs_topic IS NOT NULL ORDER BY hcs_topic", [network]);
  return rows.map((r) => r.hcs_topic).filter((t) => Number(t.split(".")[2]) < 9_000_000_000);
}

export function createLeaderboardService(deps: LeaderboardDeps): LeaderboardApi {
  return {
    async compute(request = {}) {
      const network = request.network ?? deps.network;
      const source = request.source ?? "local";
      const full = { ...request, network, source };
      let timeline: TimelineSource;
      if (deps.sourceFor) timeline = deps.sourceFor(full);
      else if (source === "local") {
        if (!deps.db) throw new LeaderboardConfigError("the local source needs a database");
        timeline = createLocalTimelineSource(deps.db, { network });
      } else {
        const agentTopic = agentTopicFor(deps.env, network);
          const skepticTopic = skepticTopicFor(deps.env, network);
          const topics = [
            ...new Set([
            ...(agentTopic ? [agentTopic] : []),
            ...(skepticTopic ? [skepticTopic] : []),
            ...(request.topics ?? []),
            ...(deps.db ? await knownTakeTopics(deps.db, network) : []),
          ]),
        ];
        if (topics.length === 0) throw new LeaderboardConfigError("no HCS topic: pass a topic or set HCS_AGENT_TOPIC_ID");
        timeline = createMirrorTimelineSource({
          mirror: deps.mirrorFor(network),
          topics,
          required: [...(agentTopic ? [agentTopic] : []), ...(request.topics ?? [])],
          ...(deps.handles ? { handles: deps.handles } : {}),
          verifyTxs: request.verifyTxs === true,
        });
      }
      return computeLeaderboard(await timeline.load(), { network, source, prices: priceBookFor(network, deps.prices), ...(deps.agentId ? { agentId: deps.agentId } : {}) });
    },
  };
}
