// Typed client for the Living Takes API (src/api). Types mirror src/shared/schemas.ts and src/api/service.ts.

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

export type GraphEvent =
  | { kind: "graph_ops"; takeId: string; ts: string; ops: GraphOp[]; nodes: GraphNode[] }
  | { kind: "conviction"; takeId: string; ts: string; value: number; delta: number; findingId?: string }
  | { kind: "take_status"; takeId: string; ts: string; status: TakeStatus }
  | { kind: "hcs"; takeId: string; ts: string; type: string; topicId: string; seq: number };

export const GRAPH_EVENT_KINDS = ["graph_ops", "conviction", "take_status", "hcs"] as const;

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
  version: number;
  ownerSig?: string;
}

export type ProfileUpdate = Omit<Profile, "userId" | "version">;

export interface Meta {
  network: Network;
  liveTx: boolean;
  dryRun: boolean;
}

/** X handle and wallet binding (src/xbot/binding.ts): both set means posts on X can place hunches. */
export interface BindStatus {
  userId: string;
  xUserId?: string;
  hederaAccount?: string;
  bound: boolean;
}

export interface BindStart {
  state: string;
  authorizeUrl: string;
  /** The text the wallet signs. */
  challenge: string;
  expiresAt: string;
}

export interface ComposeInput {
  text: string;
  amountUsd: number;
  riskDial?: number;
  condition?: TriggerCondition;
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
      headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers },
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
  bindStatus: () => request<BindStatus>("/bind/status"),
  bindStart: (redirectUri: string) => post<BindStart>("/bind/x/start", { redirectUri }),
  bindCompleteX: (state: string, code: string) => post<BindStatus & { xUsername?: string }>("/bind/x/complete", { state, code }),
  bindWallet: (state: string, accountId: string, signature: string) => post<BindStatus>("/bind/wallet", { state, accountId, signature }),
};
