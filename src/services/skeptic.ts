// Skeptic service (N6): the SkepticPort over the runtime. Off with SKEPTIC_ENABLED=0. The paper fade (SKEPTIC_FADE=1) opens rows in
// skeptic_fades and publishes SKEPTIC_REVIEW envelopes on SKEPTIC_HCS_TOPIC_ID; it never sends a transaction.
import { createPgFadeStore, createSkeptic, type SkepticIdentity, type SkepticPort } from "../agent/skeptic/index.js";
import { skepticTopicFor } from "../config/env.js";
import type { AgentTool } from "../shared/ports.js";
import type { Runtime } from "./runtime.js";

export function buildSkeptic(rt: Runtime, options: { identity?: SkepticIdentity; tools?: readonly AgentTool[] } = {}): SkepticPort | undefined {
  const { env } = rt;
  if (!env.SKEPTIC_ENABLED) return undefined;
  const identity = options.identity ?? env.SKEPTIC_IDENTITY;
  const topicId = skepticTopicFor(env, rt.network);
  return createSkeptic({
    llm: rt.llm,
    db: rt.db,
    events: rt.events,
    prices: rt.prices,
    ...(options.tools?.length ? { tools: options.tools } : {}),
    hcs: rt.hcs,
    fade: env.SKEPTIC_FADE,
    fadeStore: createPgFadeStore(rt.db),
    ...(topicId ? { topicId } : {}),
    ...(identity !== undefined ? { identity } : {}),
    logger: rt.logger.child("skeptic"),
  });
}
