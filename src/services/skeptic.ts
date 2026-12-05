// Skeptic service (N6): the SkepticPort over the runtime. Off with SKEPTIC_ENABLED=0. The paper fade (SKEPTIC_FADE=1) opens rows in
// skeptic_fades and publishes SKEPTIC_REVIEW envelopes on SKEPTIC_HCS_TOPIC_ID; it never sends a transaction.
import { createPgFadeStore, createSkeptic, type SkepticIdentity, type SkepticPort } from "../agent/skeptic/index.js";
import type { Runtime } from "./runtime.js";

export function buildSkeptic(rt: Runtime, options: { identity?: SkepticIdentity } = {}): SkepticPort | undefined {
  const { env } = rt;
  if (!env.SKEPTIC_ENABLED) return undefined;
  const identity = options.identity ?? env.SKEPTIC_IDENTITY;
  return createSkeptic({
    llm: rt.llm,
    db: rt.db,
    events: rt.events,
    prices: rt.prices,
    hcs: rt.hcs,
    fade: env.SKEPTIC_FADE,
    fadeStore: createPgFadeStore(rt.db),
    ...(env.SKEPTIC_HCS_TOPIC_ID ? { topicId: env.SKEPTIC_HCS_TOPIC_ID } : {}),
    ...(identity !== undefined ? { identity } : {}),
    logger: rt.logger.child("skeptic"),
  });
}
