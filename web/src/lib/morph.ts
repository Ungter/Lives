// Morphs: the live panel the agent builds for each take's basket (rendered by src/components/morph/MorphView.tsx).
// Types mirror src/morphs/schema.ts on the API side (MORPH_VERSION 1). Bindings are resolved by the API: every string here is display-ready.
import { API_URL, ApiClientError, isDemo, type Network, type TakeStatus } from "./api";
import { authHeaders } from "./owner-key";

export const MORPH_VERSION = 1;

export type Tone = "neutral" | "good" | "warn" | "bad" | "info" | "brand";

export interface HeaderBlock {
  kind: "header";
  title: string;
  subtitle?: string;
  badge?: string;
}
export interface StatItem {
  label: string;
  value: string;
  hint?: string;
  tone?: Tone;
  toneFrom?: "pnlUsd" | "pnlPct" | "convictionDelta";
}
export interface StatsBlock {
  kind: "stats";
  items: StatItem[];
}
export interface AllocationBlock {
  kind: "allocation";
  title?: string;
}
export type LegColumn = "venue" | "weight" | "price" | "change" | "pnl" | "status";
export interface LegsBlock {
  kind: "legs";
  title?: string;
  columns: LegColumn[];
  showReasons: boolean;
}
export interface RulesBlock {
  kind: "rules";
  title?: string;
  showModule: boolean;
}
export interface SparklineBlock {
  kind: "sparkline";
  title?: string;
  series: "conviction";
  showThresholds: boolean;
}
export interface ActivityBlock {
  kind: "activity";
  title?: string;
  limit: number;
}
export interface TextBlock {
  kind: "text";
  text: string;
  tone?: Tone;
}
export interface ActionsBlock {
  kind: "actions";
  ids: string[];
}
export type MorphBlock = HeaderBlock | StatsBlock | AllocationBlock | LegsBlock | RulesBlock | SparklineBlock | ActivityBlock | TextBlock | ActionsBlock;

interface ActionBase {
  id: string;
  label: string;
  hint?: string;
}
export interface TrimAction extends ActionBase {
  kind: "trim";
  input: { kind: "slider"; min: number; max: number; step: number; default: number };
}
export interface ExitAction extends ActionBase {
  kind: "exit";
  confirm: string;
}
export interface CheckIntervalAction extends ActionBase {
  kind: "setCheckInterval";
  options: number[];
}
export interface RegenerateAction extends ActionBase {
  kind: "regenerate";
}
export type MorphAction = TrimAction | ExitAction | CheckIntervalAction | RegenerateAction;

export type PulseId = "status" | "prices" | "conviction" | "rules" | "activity";
export interface Pulse {
  id: PulseId;
  every: number;
}

export interface LiveLeg {
  id: string;
  asset: string;
  venue: string;
  action: string;
  weight: number;
  amountUsd?: number;
  status: string;
  sign: 1 | -1;
  priceUsd?: number;
  baselineUsd?: number;
  changePct?: number;
  pnlUsd?: number;
  reason: string;
  gainsIfRight: string;
}

export interface LiveRule {
  id: string;
  kind: string;
  text: string;
  enforcement: "onchain" | "offchain";
  status: "active" | "triggered" | "cleared";
  moduleAddress?: string;
  triggeredAt?: string;
}

export interface LiveStep {
  id: string;
  kind: "phase" | "thinking" | "tool" | "message" | "result" | "error";
  title: string;
  summary?: string;
  status: "running" | "done" | "error";
  ts: string;
}

export interface LiveData {
  asOf: string;
  status: TakeStatus;
  displayStatus: string;
  network: Network;
  dryRun: boolean;
  amountUsd: number;
  direction?: string;
  horizonDays?: number;
  valueUsd?: number;
  pnlUsd?: number;
  pnlPct?: number;
  pnlSource: "executor" | "estimate" | "none";
  legs: LiveLeg[];
  legCount: number;
  openLegs: number;
  conviction?: number;
  convictionDelta?: number;
  convictionHistory: { at: string; value: number }[];
  tauTrim?: number;
  tauExit?: number;
  rules: LiveRule[];
  activeRules: number;
  onchainRules: number;
  moduleAddress?: string;
  moduleTemplate?: string;
  checkIntervalSec: number;
  nextCheckAt?: string;
  scheduleStatus?: string;
  steps: LiveStep[];
  actions: Record<string, { enabled: boolean; reason?: string }>;
  missing: string[];
}

/** GET /takes/:id/morph: the stored morph with its bindings resolved and the live data its blocks draw from. */
export interface Morph {
  v: 1;
  takeId: string;
  userId: string;
  generator: "llm" | "template";
  revision: number;
  createdAt: string;
  updatedAt: string;
  baseline: { at: string; prices: Record<string, number> };
  state: Record<string, string | number | boolean>;
  title: string;
  summary?: string;
  tone: Tone;
  card: { blocks: MorphBlock[] };
  blocks: MorphBlock[];
  actions: MorphAction[];
  pulses: Pulse[];
  live: LiveData;
  resolved: true;
}

export interface MorphActionResult {
  actionId: string;
  kind: MorphAction["kind"];
  dryRun: boolean;
  message: string;
  status?: string;
}

export interface MorphActionInput {
  /** trim: percent; setCheckInterval: seconds. */
  value?: number;
  /** Required for exit. */
  confirm?: boolean;
  requestId?: string;
}

/** Refresh interval (ms) for a morph: the fastest pulse it declares, at least 10 s, 15 s by default. */
export function pollMs(morph: Pick<Morph, "pulses"> | null | undefined): number {
  const fastest = morph?.pulses.length ? Math.min(...morph.pulses.map((p) => p.every)) : 15;
  return Math.max(10, Math.min(fastest, 60)) * 1000;
}

const enc = encodeURIComponent;

async function post<T>(path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    if (isDemo()) throw new Error("demo");
    res = await fetch(`${API_URL}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...authHeaders() }, body: JSON.stringify(body ?? {}), cache: "no-store" });
  } catch {
    // API unreachable: the demo data answers the same routes (see src/lib/demo.ts)
    const { demoRequest } = await import("./demo");
    try {
      return await demoRequest<T>(path, { method: "POST", body: JSON.stringify(body ?? {}) });
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string };
      throw new ApiClientError(e.status ?? 500, e.code ?? "demo_error", e.message ?? "Demo data error.");
    }
  }
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    throw new ApiClientError(res.status, "bad_response", `Unexpected response from the API (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    const err = (parsed as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
    throw new ApiClientError(res.status, err?.code ?? "http_error", err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  return parsed as T;
}

/** POST /takes/:id/morph/actions/:actionId: runs one of the morph's declared actions (dry run unless the API runs with LIVE_TX=1). */
export function runMorphAction(takeId: string, actionId: string, input: MorphActionInput = {}): Promise<{ morph: Morph; result: MorphActionResult }> {
  return post(`/takes/${enc(takeId)}/morph/actions/${enc(actionId)}`, input);
}

/** POST /takes/:id/morph/regenerate: rebuilds the panel's layout. */
export function regenerateMorph(takeId: string): Promise<{ morph: Morph }> {
  return post(`/takes/${enc(takeId)}/morph/regenerate`, {});
}

/** A fresh idempotency key for one click (a retried request with the same key never trims twice). */
export function newRequestId(): string {
  const rand = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `web:${rand}`;
}
