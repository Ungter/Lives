// Typed client for the Living Takes API (src/api). Types mirror src/shared/schemas.ts and src/api/service.ts.
import type { Morph } from "./morph";
import { authHeaders } from "./owner-key";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8787").replace(/\/+$/, "");

export type TakeStatus = "draft" | "armed" | "open" | "partial" | "closed" | "rejected" | "expired";
export type Network = "testnet" | "mainnet";

export type KillCondition =
  | { kind: "priceCross"; pair: string; op: "<" | ">"; level: number }
  | { kind: "healthFactorBelow"; market: string; level: number }
  | { kind: "timeAfter"; unix: number }
  | { kind: "drawdownBelow"; bps: number }
  | { kind: "evidence"; convictionBelow: number };

export interface Exposure {
  factor: string;
  sign: 1 | -1;
  assets: string[];
}

export interface Thesis {
  direction: "long" | "short" | "relative";
  exposures: Exposure[];
  events?: { question: string; side: "yes" | "no" }[];
  horizonDays: number;
  confidence: number;
  assumptions: string[];
  killConditions: KillCondition[];
}

export interface ExitRoute {
  venue: string;
  assets: string[];
  maxSlippageBps: number;
}

export interface Leg {
  id: string;
  venue: string;
  action: string;
  asset: string;
  weight: number;
  amountUsd?: number;
  reason: string;
  gainsIfRight: string;
  exitRoute?: ExitRoute;
  status: "planned" | "executing" | "open" | "exited" | "failed";
}

export interface KillConditionRecord {
  id: string;
  condition: KillCondition;
  enforcement: "onchain" | "offchain";
  status: "active" | "triggered" | "cleared";
  moduleAddress?: string;
  triggeredAt?: string;
}

export interface ExecutionView {
  stepId: string;
  kind: "native" | "evm" | "asyncIntent";
  status: string;
  txId?: string;
  dryRun: boolean;
  error?: string;
  createdAt: string;
  hashscanUrl?: string;
}

export interface TriggerCondition {
  pair: string;
  op: "<" | ">";
  level: number;
  expiresAt?: string;
}

export interface TakeView {
  id: string;
  text: string;
  status: TakeStatus;
  displayStatus: string;
  approval: "none" | "awaiting_approval" | "approved";
  network: Network;
  amountUsd: number;
  riskDialOverride?: number;
  condition?: TriggerCondition;
  questions: string[];
  rejectedReason?: string;
  hcsTopic?: string;
  hcsTopicUrl?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  thesis?: Thesis;
  thesisHash?: string;
  killConditions: KillConditionRecord[];
  legs: Leg[];
  executions: ExecutionView[];
  pnlUsd?: number;
  /** The Skeptic's review of the current proposal (blocked refuses confirm; needs_confirmation asks for acknowledgeSkeptic). */
  skeptic?: SkepticView;
}

// --- Skeptic review (mirrors src/agent/skeptic/schema.ts and SkepticView in src/api/service.ts) ----------------------------------
export interface SkepticObjection {
  kind: "missing_kill_condition" | "wrong_sign_leg" | "hidden_correlation" | "sizing" | "liquidity" | "other";
  severity: "low" | "medium" | "high";
  legId?: string;
  detail: string;
  origin?: "skeptic" | "code";
}

export interface SkepticView {
  status: "clear" | "note" | "needs_confirmation" | "blocked";
  revised: boolean;
  unavailable: boolean;
  reviewedAt: string;
  blocking: SkepticObjection[];
  confirmation: SkepticObjection[];
  notes: SkepticObjection[];
  rounds?: { objections: SkepticObjection[]; responses: { index: number; stance: "accept" | "revise" | "rebut"; rationale: string }[] }[];
  confirmedAt?: string;
}

/** The Skeptic review carried by a 409 from confirm (`error.details.skeptic`), if that is what the error is. */
export function skepticFromError(err: unknown): SkepticView | undefined {
  if (!(err instanceof ApiClientError) || err.status !== 409) return undefined;
  const skeptic = (err.details as { skeptic?: SkepticView } | undefined)?.skeptic;
  return skeptic && typeof skeptic === "object" && "status" in skeptic ? skeptic : undefined;
}

export interface TakeSummary {
  id: string;
  text: string;
  status: TakeStatus;
  displayStatus: string;
  network: Network;
  amountUsd: number;
  direction?: string;
  legCount: number;
  createdAt: string;
  closedAt?: string;
}

export type TakeOutcome =
  | { kind: "draft"; take: TakeView }
  | { kind: "needsClarification"; take: TakeView; questions: string[] }
  | { kind: "armed" | "awaiting_approval"; take: TakeView }
  | { kind: "executed"; take: TakeView; report: { status: string; dryRun: boolean; steps: unknown[] } }
  | { kind: "exited"; take: TakeView };

export type GraphNodeType = "goal" | "subgoal" | "hypothesis" | "finding" | "dead_end" | "decision";
export type GraphNodeStatus = "active" | "supported" | "disproved" | "resolved" | "superseded";

export interface GraphNode {
  id: string;
  takeId: string;
  type: GraphNodeType;
  content: string;
  source?: { type: string; ref?: string; label?: string };
  status: GraphNodeStatus;
  visible: boolean;
  parents: string[];
  meta: { polarity?: 1 | -1; strength?: number; bearsOn?: string[]; costUsd?: number; foldedSummary?: string };
  createdAt?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  relation?: string;
}

export interface GraphResponse {
  takeId: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  conviction: number;
  history: { value: number; delta: number; findingId?: string; at: string }[];
  thresholds: { tauTrim: number; tauExit: number };
}

export type GraphOp =
  | { op: "add"; node: { id?: string } }
  | { op: "edit"; id: string }
  | { op: "link"; from: string; to: string; relation?: string }
  | { op: "remove"; id: string }
  | { op: "fold"; ids: string[]; summary: string }
  | { op: "unfold"; ids: string[] };

// --- agent activity (mirrors AgentStepSchema in src/shared/schemas.ts) -----------------------------------------------------------
export type AgentPhase = "intake" | "thesis" | "plan" | "skeptic" | "morph" | "execute" | "rules" | "monitor";
/** phase: a stage of the run (children carry parentId); thinking: a model turn; tool: one tool call; message/result/error: notes. */
export type AgentStepKind = "phase" | "thinking" | "tool" | "message" | "result" | "error";

/** One step of an agent run. The same step is sent again when it changes (running, then done or error): upsert by `id`. */
export interface AgentStep {
  id: string;
  runId: string;
  takeId?: string;
  seq: number;
  parentId?: string;
  ts: string;
  phase: AgentPhase;
  kind: AgentStepKind;
  title: string;
  summary?: string;
  tool?: { name: string; input?: string; output?: string };
  status: "running" | "done" | "error";
  durationMs?: number;
}

export interface StreamHandlers {
  /** The run started; `takeId` arrives with the first step that has one. */
  onRun?: (run: { runId: string; takeId?: string }) => void;
  onStep?: (step: AgentStep) => void;
  signal?: AbortSignal;
}

export type GraphEvent =
  | { kind: "agent_step"; takeId: string; ts: string; step: AgentStep }
  | { kind: "graph_ops"; takeId: string; ts: string; ops: GraphOp[]; nodes: GraphNode[] }
  | { kind: "conviction"; takeId: string; ts: string; value: number; delta: number; findingId?: string }
  | { kind: "take_status"; takeId: string; ts: string; status: TakeStatus }
  | { kind: "hcs"; takeId: string; ts: string; type: string; topicId: string; seq: number };

export const GRAPH_EVENT_KINDS = ["agent_step", "graph_ops", "conviction", "take_status", "hcs"] as const;

export interface HcsEntry {
  seq: number;
  type: string;
  timestamp: string;
  source: "mirror" | "local";
  dryRun: boolean;
  hash?: string;
  hashes?: Record<string, string>;
  body?: Record<string, unknown>;
  valid: boolean;
}

export interface HcsResponse {
  takeId: string;
  topicId: string | null;
  topicUrl?: string;
  entries: HcsEntry[];
  mirrorError?: string;
}

export interface Caps {
  perTxUsd: number;
  perDayUsd: number;
  perTakeUsd: number;
  maxSlippageBps: number;
  maxPriceImpactBps: number;
  maxLegWeight: number;
  maxVenueWeight: number;
  reserveHbar: number;
  dataPerRequestUsd: number;
  dataPerTakeUsd: number;
  dataPerDayUsd: number;
}

export interface Profile {
  userId: string;
  riskDial: number;
  maxLeverage: number;
  bannedAssets: string[];
  preferredVenues: string[];
  tauTrim: number;
  tauExit: number;
  trimPct: number;
  caps: Caps;
  autonomyThresholdUsd: number;
  maxDrawdownBps: number;
  /** How often a take's on-chain rule module re-checks itself (seconds, CHECK_INTERVAL_MIN_SEC..MAX). Each check costs HBAR. */
  checkIntervalSec: number;
  version: number;
  ownerSig?: string;
}

/** Bounds of the rule-module check interval (mirrors src/shared/schemas.ts). */
export const CHECK_INTERVAL_MIN_SEC = 300;
export const CHECK_INTERVAL_MAX_SEC = 30 * 86_400;

export type ProfileUpdate = Omit<Profile, "userId" | "version">;

export interface Meta {
  network: Network;
  liveTx: boolean;
  dryRun: boolean;
  /** Cost of a scheduled on-chain check at today's gas price (absent when the API cannot price it). */
  checks?: { hbarPerCheck: number; reserveHbar: number; usdPerHbar?: number };
}

export interface ComposeInput {
  text: string;
  amountUsd: number;
  riskDial?: number;
  condition?: TriggerCondition;
  /** This take's check interval (seconds); default: the profile's. */
  checkIntervalSec?: number;
}

export class ApiClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** "path: message" lines of a validation_error. */
  get fieldErrors(): { path: string; message: string }[] {
    return Array.isArray(this.details)
      ? (this.details as unknown[]).filter((d): d is { path: string; message: string } => typeof d === "object" && d !== null && "message" in d)
      : [];
  }
}

// demo data (src/lib/demo.ts) answers when the API cannot be reached; NEXT_PUBLIC_DEMO=0 turns that off
const DEMO_ALLOWED = process.env.NEXT_PUBLIC_DEMO !== "0";
let demoOn = false;
const demoListeners = new Set<(on: boolean) => void>();

/** Calls back with true once the app falls back to demo data; returns an unsubscribe function. */
export function onDemoChange(cb: (on: boolean) => void): () => void {
  demoListeners.add(cb);
  cb(demoOn);
  return () => demoListeners.delete(cb);
}
export const isDemo = () => demoOn;

async function viaDemo<T>(path: string, init: RequestInit): Promise<T> {
  if (!demoOn) {
    demoOn = true;
    demoListeners.forEach((cb) => cb(true));
  }
  const { demoRequest } = await import("./demo");
  try {
    return await demoRequest<T>(path, init);
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    throw new ApiClientError(e.status ?? 500, e.code ?? "demo_error", e.message ?? "Demo data error.");
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...authHeaders(), ...init.headers },
      cache: "no-store",
    });
  } catch {
    if (DEMO_ALLOWED) return viaDemo<T>(path, init);
    throw new ApiClientError(0, "network_error", `Cannot reach the API at ${API_URL}. Is it running?`);
  }
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    throw new ApiClientError(res.status, "bad_response", `Unexpected response from the API (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string; details?: unknown } } | undefined)?.error;
    throw new ApiClientError(res.status, err?.code ?? "http_error", err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  return body as T;
}

/**
 * POST that answers with a server-sent event stream: `run`, `step` (AgentStep, upsert by id), then `outcome` (resolves) or `error`
 * (rejects). Without the API (demo mode) the plain endpoint runs and the steps are simulated.
 */
async function stream<T>(path: string, body: unknown, handlers: StreamHandlers = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", ...authHeaders() },
      body: JSON.stringify(body ?? {}),
      cache: "no-store",
      signal: handlers.signal,
    });
  } catch (err) {
    if (handlers.signal?.aborted) throw err;
    if (!DEMO_ALLOWED) throw new ApiClientError(0, "network_error", `Cannot reach the API at ${API_URL}. Is it running?`);
    const { demoStream } = await import("./demo");
    if (!demoOn) {
      demoOn = true;
      demoListeners.forEach((cb) => cb(true));
    }
    return demoStream<T>(path.replace(/\/stream$/, ""), body, handlers);
  }
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    let err: { code?: string; message?: string; details?: unknown } | undefined;
    try {
      err = (JSON.parse(text) as { error?: typeof err }).error;
    } catch {
      // not JSON
    }
    throw new ApiClientError(res.status, err?.code ?? "http_error", err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if (data.length === 0) continue;
      const payload = JSON.parse(data.join("\n")) as unknown;
      if (event === "run") handlers.onRun?.(payload as { runId: string; takeId?: string });
      else if (event === "step") handlers.onStep?.(payload as AgentStep);
      else if (event === "outcome") return payload as T;
      else if (event === "error") {
        const e = (payload as { error?: { code?: string; message?: string; details?: unknown; status?: number } }).error ?? {};
        throw new ApiClientError(e.status ?? 500, e.code ?? "stream_error", e.message ?? "The agent run failed.", e.details);
      }
    }
  }
  throw new ApiClientError(0, "stream_closed", "The agent stream closed before the run finished.");
}

const post = <T>(path: string, body?: unknown) => request<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
const enc = encodeURIComponent;

export const api = {
  meta: () => request<Meta>("/meta"),
  compose: (input: ComposeInput) => post<TakeOutcome>("/takes", input),
  clarify: (id: string, answer: string) => post<TakeOutcome>(`/takes/${enc(id)}/clarify`, { answer }),
  confirm: (id: string) => post<TakeOutcome>(`/takes/${enc(id)}/confirm`),
  approve: (id: string) => post<TakeOutcome>(`/takes/${enc(id)}/approve`),
  exit: (id: string, reason?: string) => post<TakeOutcome>(`/takes/${enc(id)}/exit`, reason ? { reason } : undefined),
  listTakes: () => request<{ takes: TakeSummary[] }>("/takes").then((r) => r.takes),
  getTake: (id: string) => request<{ take: TakeView }>(`/takes/${enc(id)}`).then((r) => r.take),
  getGraph: (id: string) => request<GraphResponse>(`/takes/${enc(id)}/graph`),
  getHcs: (id: string) => request<HcsResponse>(`/takes/${enc(id)}/hcs`),
  getProfile: () => request<{ profile: Profile }>("/profile").then((r) => r.profile),
  putProfile: (profile: ProfileUpdate) => request<{ profile: Profile }>("/profile", { method: "PUT", body: JSON.stringify(profile) }).then((r) => r.profile),
  eventsUrl: (id: string) => `${API_URL}/takes/${enc(id)}/events`,

  // Streaming agent runs: same results as compose/clarify/confirm, plus every step as it happens.
  streamCompose: (input: ComposeInput, handlers?: StreamHandlers) => stream<TakeOutcome>("/takes/stream", input, handlers),
  streamClarify: (id: string, answer: string, handlers?: StreamHandlers) => stream<TakeOutcome>(`/takes/${enc(id)}/clarify/stream`, { answer }, handlers),
  streamConfirm: (id: string, options: { acknowledgeSkeptic?: boolean } = {}, handlers?: StreamHandlers) =>
    stream<TakeOutcome>(`/takes/${enc(id)}/confirm/stream`, options, handlers),
  /** Recorded steps of every run on the take (compose, confirm, monitoring), oldest first. */
  getActivity: (id: string, limit = 200) => request<{ steps: AgentStep[] }>(`/takes/${enc(id)}/activity?limit=${limit}`).then((r) => r.steps),
  /** The take's morph (see src/lib/morph.ts), or null before the agent built one. */
  getMorph: (id: string) => request<{ morph: Morph | null }>(`/takes/${enc(id)}/morph`).then((r) => r.morph),
};
