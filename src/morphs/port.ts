// Morphs: the live panel the agent builds for each take's basket, shown on the web's /takes pages. This is the port the take service
// and the API call; the morph framework (src/morphs) implements it.
import type { MorphActionKind, ResolvedMorph } from "./schema.js";

export interface MorphService {
  /** Builds (or rebuilds) the take's morph once its basket exists. Called inside the "morph" phase of the compose run. */
  build(input: { userId: string; takeId: string }): Promise<void>;
}

/** What the panel's routes need beyond building (src/morphs/service.ts implements it). */
export interface MorphActionHost {
  /** The take service's exit (status transitions, events, conditional disarm). */
  exit(userId: string, takeId: string, reason: string): Promise<unknown>;
}

export interface MorphActionRequest {
  userId: string;
  takeId: string;
  actionId: string;
  /** trim: percent; setCheckInterval: seconds (one of the action's options). */
  value?: number;
  /** Required for exit: the owner confirmed the action's prompt. */
  confirm?: boolean;
  /** Idempotency key of the request (trims are idempotent per request id). Default: a fresh one. */
  requestId?: string;
}

export interface MorphActionResult {
  actionId: string;
  kind: MorphActionKind;
  /** True unless LIVE_TX=1: nothing was sent. */
  dryRun: boolean;
  message: string;
  /** Take status after the action, when it ran through the executor / take service. */
  status?: string;
}

export interface MorphPanel extends MorphService {
  /** The take's morph with live data, or null when the take has no basket yet. A take with legs but no morph gets a template one. */
  get(input: { userId: string; takeId: string }): Promise<ResolvedMorph | null>;
  regenerate(input: { userId: string; takeId: string }): Promise<ResolvedMorph>;
  act(request: MorphActionRequest, host: MorphActionHost): Promise<{ morph: ResolvedMorph; result: MorphActionResult }>;
}

export function isMorphPanel(service: MorphService | undefined): service is MorphPanel {
  return !!service && typeof (service as Partial<MorphPanel>).get === "function" && typeof (service as Partial<MorphPanel>).act === "function";
}
