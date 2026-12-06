// Demo data for when the API is not reachable (backend not running, or blocked: see docs/blockers.md).
// It answers the same routes as src/api with sample hunches so every screen can be clicked through.
// Nothing here is real: no model call, no quote, no transaction. The nav shows a "demo data" tag while it is in use.
import type { AgentPhase, AgentStep, GraphEdge, GraphNode, GraphResponse, HcsEntry, HcsResponse, KillConditionRecord, Leg, Meta, Profile, StreamHandlers, TakeOutcome, TakeSummary, TakeView, Thesis, TriggerCondition } from "./api";

type Theme = {
  match: RegExp;
  factor: string;
  network: "testnet" | "mainnet";
  venue: string;
  days: number;
  legs: { asset: string; weight: number; reason: string; venue?: string; action?: string }[];
  assumptions: string[];
  findings: { text: string; source: string; polarity: 1 | -1; strength: number }[];
};

// stock legs only exist on mainnet through SODAX (N2, eligibility-gated); crypto legs run on testnet venues
const THEMES: Theme[] = [
  {
    match: /quantum/i,
    factor: "quantum computing stocks",
    network: "mainnet",
    venue: "sodax",
    days: 116,
    legs: [
      { asset: "IBM", weight: 0.4, reason: "Largest installed base of quantum systems and a public error-correction roadmap." },
      { asset: "GOOGL", weight: 0.35, reason: "Willow chip results; quantum is a small but visible part of a large, liquid name." },
      { asset: "QUBT", weight: 0.25, reason: "Pure-play exposure: moves the most when quantum sentiment moves." },
    ],
    assumptions: ["Quantum names keep outperforming the Nasdaq through Q1", "Government and cloud funding keeps growing", "No major setback in error-correction results"],
    findings: [
      { text: "Quantum stocks up 4.1% this week", source: "Price · Pyth", polarity: 1, strength: 0.06 },
      { text: "New government quantum funding", source: "News · x402", polarity: 1, strength: 0.03 },
      { text: "Rate-cut odds fell", source: "News · x402", polarity: -1, strength: 0.04 },
      { text: "Big cloud deal for quantum compute", source: "News · x402", polarity: 1, strength: 0.05 },
      { text: "Analysts raise 2027 revenue forecasts", source: "News · x402", polarity: 1, strength: 0.08 },
      { text: "Short interest down 12%", source: "News · x402", polarity: 1, strength: 0.04 },
    ],
  },
  {
    match: /memory|chip|semiconductor|dram|hbm|nand/i,
    factor: "memory chip prices",
    network: "mainnet",
    venue: "sodax",
    days: 90,
    legs: [
      { asset: "MU", weight: 0.5, reason: "Largest US memory maker; earnings track DRAM and HBM prices closely." },
      { asset: "WDC", weight: 0.3, reason: "NAND exposure: gains when flash supply stays tight." },
      { asset: "STX", weight: 0.2, reason: "Storage demand from AI data centres." },
    ],
    assumptions: ["DRAM contract prices keep rising this quarter", "HBM demand from AI servers outpaces new supply", "No inventory glut in consumer devices"],
    findings: [
      { text: "DRAM contract prices up 8% month on month", source: "News · x402", polarity: 1, strength: 0.07 },
      { text: "Smartphone shipments revised down", source: "News · x402", polarity: -1, strength: 0.05 },
    ],
  },
  {
    match: /gold|bullion|xau/i,
    factor: "the gold price",
    network: "mainnet",
    venue: "sodax",
    days: 60,
    legs: [
      { asset: "PAXG", weight: 0.6, reason: "Token backed one-to-one by allocated gold; tracks spot." },
      { asset: "XAUT", weight: 0.4, reason: "Second gold-backed token, spreads custody risk." },
    ],
    assumptions: ["Central banks keep buying gold", "Real yields fall or stay flat", "The dollar does not rally hard"],
    findings: [
      { text: "Central bank purchases at a record pace", source: "News · x402", polarity: 1, strength: 0.06 },
      { text: "Gold up 1.8% this week", source: "Price · Pyth", polarity: 1, strength: 0.05 },
    ],
  },
  {
    match: /power|energy|electric|grid|nuclear|utilit/i,
    factor: "power demand from AI data centres",
    network: "mainnet",
    venue: "sodax",
    days: 120,
    legs: [
      { asset: "VST", weight: 0.4, reason: "Merchant power producer that sells straight into data-centre demand." },
      { asset: "CEG", weight: 0.35, reason: "Largest nuclear fleet; long contracts with hyperscalers." },
      { asset: "NEE", weight: 0.25, reason: "Renewables build-out tied to new load growth." },
    ],
    assumptions: ["Data-centre power contracts keep getting signed", "Grid connection delays do not cap demand", "Power prices stay high"],
    findings: [
      { text: "New nuclear supply deal with a hyperscaler", source: "News · x402", polarity: 1, strength: 0.07 },
      { text: "Utility capex plans raised again", source: "News · x402", polarity: 1, strength: 0.04 },
    ],
  },
  {
    match: /hbar|hedera|sauce|crypto|defi/i,
    factor: "HBAR and the Hedera ecosystem",
    network: "testnet",
    venue: "saucerswap_v2",
    days: 30,
    legs: [
      { asset: "HBAR", weight: 0.5, reason: "The base asset of the thesis." },
      { asset: "HBARX", weight: 0.3, reason: "Liquid-staked HBAR: same price exposure plus staking yield.", venue: "stader", action: "stake" },
      { asset: "SAUCE", weight: 0.2, reason: "Largest Hedera DEX token; tends to move with ecosystem activity." },
    ],
    assumptions: ["Network activity keeps growing", "ETF flows pick up", "No large unlock in the period"],
    findings: [
      { text: "HBAR up 6% this week", source: "Price · Pyth", polarity: 1, strength: 0.05 },
      { text: "DEX volume on Hedera down 9%", source: "Chain · mirror node", polarity: -1, strength: 0.03 },
    ],
  },
];

const ANCHOR = Date.parse("2026-12-03T22:40:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const hex = (seed: string) => {
  let h = 2166136261;
  let out = "";
  for (let i = 0; out.length < 64; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i % seed.length) ^ i, 16777619) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return `0x${out.slice(0, 64)}`;
};

function killConditions(id: string, createdMs: number, days: number): KillConditionRecord[] {
  return [
    { id: `${id}-k1`, condition: { kind: "drawdownBelow", bps: 2000 }, enforcement: "onchain", status: "active", moduleAddress: "0.0.7219344" },
    { id: `${id}-k2`, condition: { kind: "timeAfter", unix: Math.floor((createdMs + days * 86400000) / 1000) }, enforcement: "onchain", status: "active", moduleAddress: "0.0.7219344" },
    { id: `${id}-k3`, condition: { kind: "evidence", convictionBelow: 0.2 }, enforcement: "offchain", status: "active" },
  ];
}

function buildTake(id: string, text: string, amountUsd: number, theme: Theme, createdMs: number, condition?: TriggerCondition, riskDial?: number): TakeView {
  const kills = killConditions(id, createdMs, theme.days);
  const legs: Leg[] = theme.legs.map((l, i) => ({
    id: `${id}-l${i + 1}`,
    venue: l.venue ?? theme.venue,
    action: l.action ?? "swap",
    asset: l.asset,
    weight: l.weight,
    amountUsd: Math.round(amountUsd * l.weight * 100) / 100,
    reason: l.reason,
    gainsIfRight: `Holding ${l.asset} gains if ${theme.factor} rise${theme.factor.endsWith("s") ? "" : "s"}: the position appreciates with the asset.`,
    exitRoute: { venue: l.venue ?? theme.venue, assets: [l.asset, "USDC"], maxSlippageBps: 100 },
    status: "planned",
  }));
  const thesis: Thesis = {
    direction: "long",
    exposures: [{ factor: theme.factor, sign: 1, assets: theme.legs.map((l) => l.asset) }],
    horizonDays: theme.days,
    confidence: 0.62,
    assumptions: theme.assumptions,
    killConditions: kills.map((k) => k.condition),
  };
  return {
    id,
    text,
    status: "draft",
    displayStatus: "draft",
    approval: "none",
    network: theme.network,
    amountUsd,
    riskDialOverride: riskDial,
    condition,
    questions: [],
    hcsTopic: "0.0.11722570",
    hcsTopicUrl: "https://hashscan.io/testnet/topic/0.0.11722570",
    createdAt: iso(createdMs),
    updatedAt: iso(createdMs),
    thesis,
    thesisHash: hex(id + text),
    killConditions: kills,
    legs,
    executions: [],
  };
}

function open(take: TakeView, atMs: number): TakeView {
  take.status = "open";
  take.displayStatus = "open";
  take.approval = take.approval === "awaiting_approval" ? "approved" : take.approval;
  take.updatedAt = iso(atMs);
  take.legs = take.legs.map((l) => ({ ...l, status: "open" }));
  take.executions = take.legs.map((l, i) => ({
    stepId: `${take.id}-s${i + 1}`,
    kind: l.venue === "sodax" ? "asyncIntent" : "evm",
    status: "simulated",
    dryRun: true,
    createdAt: iso(atMs + i * 1000),
  }));
  return take;
}

// ---- store -------------------------------------------------------------

interface DemoState {
  takes: TakeView[];
  graphs: Record<string, { conviction: number; findings: number; history: GraphResponse["history"] }>;
  profile: Profile;
  seq: number;
  /** Recorded agent steps per take (streamed runs append here; seeded takes get a monitoring run). */
  activity: Record<string, AgentStep[]>;
}

function seed(): DemoState {
  const q = open(buildTake("demo-quantum", "Quantum computing stocks will have a strong Q1", 50, THEMES[0], ANCHOR), ANCHOR + 60000);
  q.pnlUsd = 3.2;
  const m = buildTake("demo-memory", "Memory chips stay in short supply", 250, THEMES[1], ANCHOR - 86400000);
  m.status = "draft";
  m.displayStatus = "awaiting_approval";
  m.approval = "awaiting_approval";
  const g = buildTake("demo-gold", "Gold hits a new high", 40, THEMES[2], ANCHOR - 2 * 86400000, { pair: "PAXG/USD", op: "<", level: 2600 });
  g.status = "armed";
  g.displayStatus = "armed";
  const p = open(buildTake("demo-power", "AI keeps driving power demand", 80, THEMES[3], ANCHOR - 20 * 86400000), ANCHOR - 20 * 86400000 + 60000);
  p.status = "closed";
  p.displayStatus = "closed";
  p.closedAt = iso(ANCHOR - 4 * 86400000);
  p.pnlUsd = 9.6;
  p.legs = p.legs.map((l) => ({ ...l, status: "exited" }));
  p.killConditions = p.killConditions.map((k) => (k.condition.kind === "timeAfter" ? k : { ...k, status: "cleared" }));
  return {
    takes: [q, m, g, p],
    graphs: {
      "demo-quantum": { conviction: 0.72, findings: 6, history: [] },
      "demo-memory": { conviction: 0.5, findings: 0, history: [] },
      "demo-gold": { conviction: 0.5, findings: 0, history: [] },
      "demo-power": { conviction: 0.61, findings: 2, history: [] },
    },
    profile: {
      userId: "demo",
      riskDial: 1,
      maxLeverage: 1.5,
      bannedAssets: [],
      preferredVenues: ["saucerswap_v2", "stader", "sodax"],
      tauTrim: 0.4,
      tauExit: 0.2,
      trimPct: 25,
      caps: { perTxUsd: 100, perDayUsd: 500, perTakeUsd: 250, maxSlippageBps: 100, maxPriceImpactBps: 200, maxLegWeight: 0.6, maxVenueWeight: 0.8, reserveHbar: 5, dataPerRequestUsd: 0.05, dataPerTakeUsd: 1, dataPerDayUsd: 5 },
      autonomyThresholdUsd: 100,
      maxDrawdownBps: 2000,
      checkIntervalSec: 3600,
      version: 3,
    },
    seq: 0,
    activity: {},
  };
}

let state: DemoState | null = null;
const db = () => (state ??= seed());
const theme = (text: string) => THEMES.find((t) => t.match.test(text));
const find = (id: string) => {
  const t = db().takes.find((x) => x.id === id);
  if (!t) throw Object.assign(new Error("Take not found."), { status: 404, code: "not_found" });
  return t;
};
const clone = <T,>(v: T): T => structuredClone(v);

// ---- graph and audit log ------------------------------------------------

function graphFor(take: TakeView): GraphResponse {
  const meta = db().graphs[take.id] ?? { conviction: 0.5, findings: 0, history: [] };
  const th = theme(take.text) ?? THEMES[4];
  const created = Date.parse(take.createdAt);
  const nodes: GraphNode[] = [{ id: `${take.id}-goal`, takeId: take.id, type: "goal", content: take.text, status: "active", visible: true, parents: [], meta: {} }];
  const edges: GraphEdge[] = [];
  (take.thesis?.assumptions ?? []).forEach((a, i) => {
    const id = `${take.id}-h${i}`;
    nodes.push({ id, takeId: take.id, type: "hypothesis", content: a, status: "active", visible: true, parents: [`${take.id}-goal`], meta: {} });
    edges.push({ from: `${take.id}-goal`, to: id });
  });
  const history: GraphResponse["history"] = [];
  let c = 0.5;
  th.findings.slice(0, meta.findings).forEach((f, i) => {
    const id = `${take.id}-f${i}`;
    const parent = `${take.id}-h${i % Math.max(1, take.thesis?.assumptions.length ?? 1)}`;
    nodes.push({ id, takeId: take.id, type: "finding", content: f.text, source: { type: f.source.split(" · ")[0].toLowerCase(), label: f.source }, status: f.polarity > 0 ? "supported" : "active", visible: true, parents: [parent], meta: { polarity: f.polarity, strength: f.strength, bearsOn: [parent], costUsd: f.source.includes("x402") ? 0.02 : 0 }, createdAt: iso(created + (i + 1) * 9 * 3600000) });
    edges.push({ from: parent, to: id, relation: f.polarity > 0 ? "supports" : "weakens" });
    c = Math.round((c + f.polarity * f.strength) * 100) / 100;
    history.push({ value: c, delta: f.polarity * f.strength, findingId: id, at: iso(created + (i + 1) * 9 * 3600000) });
  });
  return { takeId: take.id, nodes, edges, conviction: meta.findings ? c : meta.conviction, history, thresholds: { tauTrim: db().profile.tauTrim, tauExit: db().profile.tauExit } };
}

function hcsFor(take: TakeView): HcsResponse {
  const created = Date.parse(take.createdAt);
  const entries: HcsEntry[] = [{ seq: 1, type: "THESIS_COMMITTED", timestamp: iso(created), source: "local", dryRun: true, hash: take.thesisHash, valid: true }];
  if (take.status !== "draft" || take.approval === "awaiting_approval") entries.push({ seq: 2, type: "PLAN_CONFIRMED", timestamp: iso(created + 30000), source: "local", dryRun: true, valid: true });
  take.executions.forEach((e, i) => entries.push({ seq: 3 + i, type: "EXECUTION", timestamp: e.createdAt, source: "local", dryRun: true, body: { step: e.stepId }, valid: true }));
  graphFor(take).history.forEach((h, i) => entries.push({ seq: 10 + i, type: "CONVICTION", timestamp: h.at, source: "local", dryRun: true, body: { value: h.value }, valid: true }));
  if (take.closedAt) entries.push({ seq: 99, type: "TAKE_CLOSED", timestamp: take.closedAt, source: "local", dryRun: true, valid: true });
  return { takeId: take.id, topicId: take.hcsTopic ?? null, topicUrl: take.hcsTopicUrl, entries };
}

const summary = (t: TakeView): TakeSummary => ({ id: t.id, text: t.text, status: t.status, displayStatus: t.displayStatus, network: t.network, amountUsd: t.amountUsd, direction: t.thesis?.direction, legCount: t.legs.length, createdAt: t.createdAt, closedAt: t.closedAt });

// ---- routes ------------------------------------------------------------

function confirm(take: TakeView): TakeOutcome {
  const now = Date.now();
  if (take.condition) {
    take.status = "armed";
    take.displayStatus = "armed";
    return { kind: "armed", take: clone(take) };
  }
  if (take.amountUsd > db().profile.autonomyThresholdUsd && take.approval !== "approved") {
    take.approval = "awaiting_approval";
    take.displayStatus = "awaiting_approval";
    return { kind: "awaiting_approval", take: clone(take) };
  }
  open(take, now);
  return { kind: "executed", take: clone(take), report: { status: "done", dryRun: true, steps: take.executions } };
}

function draftFrom(id: string, text: string, amountUsd: number, th: Theme, condition?: TriggerCondition, riskDial?: number): TakeView {
  const take = buildTake(id, text, amountUsd, th, Date.now(), condition, riskDial);
  const [a, b] = th.legs;
  // a light Skeptic note so the review screen shows what objections look like
  if (a && b) {
    take.skeptic = {
      status: "note",
      revised: false,
      unavailable: false,
      reviewedAt: iso(Date.now()),
      blocking: [],
      confirmation: [],
      notes: [{ kind: "hidden_correlation", severity: "low", detail: `${a.asset} and ${b.asset} tend to move together, so the basket is less diversified than three legs suggest.`, origin: "skeptic" }],
    };
  }
  db().takes.unshift(take);
  db().graphs[id] = { conviction: 0.5, findings: 0, history: [] };
  return take;
}

export async function demoRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  // a short pause so loading states show the way they will with the real agent
  await new Promise((r) => setTimeout(r, path.endsWith("/takes") && init.method === "POST" ? 1400 : 120));
  const method = init.method ?? "GET";
  const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  const parts = path.split("?")[0].split("/").filter(Boolean).map(decodeURIComponent);
  const out = (v: unknown) => clone(v) as T;

  if (parts[0] === "meta") return out({ network: "testnet", liveTx: false, dryRun: true, checks: { hbarPerCheck: 2.6, reserveHbar: 40, usdPerHbar: 0.18 } } satisfies Meta);
  if (parts[0] === "profile" && parts[1] === "stocks-eligibility") {
    // tokenized stocks need the real API, a linked wallet and STOCKS_ENABLED=1: demo data only reports them as off
    if (method !== "GET") throw Object.assign(new Error("Tokenized stocks are not available with demo data."), { status: 409, code: "conflict" });
    return out({ enabled: false, stocksEligible: false, ownerKey: false, blocked: [], demo: true });
  }
  if (parts[0] === "profile") {
    if (method === "PUT") db().profile = { ...db().profile, ...(body as Partial<Profile>), version: db().profile.version + 1 };
    return out({ profile: db().profile });
  }
  if (parts[0] !== "takes") throw Object.assign(new Error("Not found."), { status: 404, code: "not_found" });

  if (parts.length === 1 && method === "GET") return out({ takes: db().takes.map(summary) });
  if (parts.length === 1 && method === "POST") {
    const text = String(body.text ?? "").trim();
    const id = `demo-${++db().seq}`;
    const th = theme(text);
    const condition = body.condition as TriggerCondition | undefined;
    const riskDial = body.riskDial as number | undefined;
    if (!th) {
      const take = draftFrom(id, text, Number(body.amountUsd), THEMES[4], condition, riskDial);
      take.questions = ["Which market or assets should this trade? For example a sector, a commodity or a token."];
      return out({ kind: "needsClarification", take, questions: take.questions } satisfies TakeOutcome);
    }
    return out({ kind: "draft", take: draftFrom(id, text, Number(body.amountUsd), th, condition, riskDial) } satisfies TakeOutcome);
  }

  const take = find(parts[1]);
  if (parts.length === 2) return out({ take });
  switch (parts[2]) {
    case "graph":
      return out(graphFor(take));
    case "hcs":
      return out(hcsFor(take));
    case "activity":
      return out({ steps: (db().activity[take.id] ??= monitorRun(take)) });
    case "morph": {
      const { demoMorphRoute } = await import("./morph-demo");
      return out(demoMorphRoute(take, () => graphFor(take), parts.slice(3), method, body, db().activity[take.id]));
    }
    case "clarify": {
      const th = theme(`${take.text} ${String(body.answer ?? "")}`) ?? THEMES[4];
      db().takes = db().takes.filter((t) => t.id !== take.id);
      return out({ kind: "draft", take: draftFrom(take.id, take.text, take.amountUsd, th, take.condition, take.riskDialOverride) } satisfies TakeOutcome);
    }
    case "confirm":
      return out(confirm(take));
    case "approve":
      take.approval = "approved";
      return out(confirm(take));
    case "exit":
      if (take.status === "draft") db().takes = db().takes.filter((t) => t.id !== take.id);
      take.status = "closed";
      take.displayStatus = "closed";
      take.closedAt = iso(Date.now());
      take.legs = take.legs.map((l) => ({ ...l, status: l.status === "open" ? "exited" : l.status }));
      return out({ kind: "exited", take } satisfies TakeOutcome);
  }
  throw Object.assign(new Error("Not found."), { status: 404, code: "not_found" });
}


// --- streaming runs (demo): a scripted sequence of agent steps, then the same answer as the plain route ---------------------------
type ScriptStep = { kind: Exclude<AgentStep["kind"], "phase">; title: string; summary: string; tool?: string; input?: string; output?: string };
type ScriptPhase = { phase: AgentPhase; title: string; summary: string; steps: ScriptStep[] };

const DEMO_SCRIPTS: Record<"compose" | "clarify" | "confirm", ScriptPhase[]> = {
  compose: [
    {
      phase: "thesis",
      title: "Reading your hunch",
      summary: "Turned the text into a direction, exposures and a horizon.",
      steps: [
        { kind: "thinking", title: "Thinking about the claim", summary: "What has to be true for this to pay off, and over what horizon." },
        { kind: "tool", title: "Searched the news", summary: "Recent coverage of the assets the hunch names.", tool: "web_search", input: '{ "query": "latest outlook" }', output: "8 results" },
        { kind: "tool", title: "Read a source", summary: "Pulled the key numbers from the top result.", tool: "fetch_page" },
        { kind: "result", title: "Thesis drafted", summary: "Long, three assumptions, three kill conditions." },
      ],
    },
    {
      phase: "plan",
      title: "Building the basket",
      summary: "Checked venues, quoted each leg and sized the weights.",
      steps: [
        { kind: "tool", title: "Searched the catalog", summary: "Found tradable assets that gain if you are right.", tool: "catalog_search" },
        { kind: "tool", title: "Quoted the main leg", summary: "Price and slippage within your 1% limit.", tool: "quote", input: '{ "amountUsd": 25 }', output: '{ "priceImpactBps": 18 }' },
        { kind: "tool", title: "Quoted the other legs", summary: "All legs fill inside your limits.", tool: "quote" },
        { kind: "thinking", title: "Sizing the weights", summary: "Capped each leg at your per-position limit." },
      ],
    },
    {
      phase: "skeptic",
      title: "Skeptic review",
      summary: "A second agent looked for wrong-sign legs and missing exits.",
      steps: [{ kind: "message", title: "One note, nothing blocking", summary: "Two legs are correlated; the basket is less diversified than it looks." }],
    },
    {
      phase: "morph",
      title: "Building your morph",
      summary: "Laid out a live panel for the basket.",
      steps: [{ kind: "tool", title: "Laid out the panel", summary: "Prices, conviction and exit rules in one view.", tool: "build_morph" }],
    },
  ],
  clarify: [
    {
      phase: "thesis",
      title: "Reading your answer",
      summary: "Folded your answer into the thesis.",
      steps: [
        { kind: "thinking", title: "Updating the thesis", summary: "Your answer names the market to trade." },
        { kind: "result", title: "Thesis drafted", summary: "Long, three assumptions." },
      ],
    },
    { phase: "plan", title: "Building the basket", summary: "Quoted each leg and sized the weights.", steps: [{ kind: "tool", title: "Quoted the legs", summary: "All legs fill inside your limits.", tool: "quote" }] },
  ],
  confirm: [
    {
      phase: "execute",
      title: "Executing the basket",
      summary: "Opened the take on the vault and ran each leg.",
      steps: [
        { kind: "tool", title: "Opened the take on the vault", summary: "Exit routes registered before anything was bought.", tool: "vault_open_take" },
        { kind: "tool", title: "Bought the legs", summary: "Dry-run: each swap simulated, nothing sent.", tool: "swap" },
      ],
    },
    {
      phase: "rules",
      title: "Installing exit rules",
      summary: "Deployed the on-chain rule module and booked its first check.",
      steps: [
        { kind: "tool", title: "Deployed the rule module", summary: "Kill conditions compiled into a contract the vault trusts.", tool: "rule_install" },
        { kind: "tool", title: "Booked the first check", summary: "Scheduled on Hedera at your check interval.", tool: "schedule_check" },
        { kind: "result", title: "Watching", summary: "The agent keeps reading evidence; the contract keeps checking prices." },
      ],
    },
  ],
};

function scriptFor(path: string): ScriptPhase[] {
  if (/\/confirm$/.test(path)) return DEMO_SCRIPTS.confirm;
  if (/\/clarify$/.test(path)) return DEMO_SCRIPTS.clarify;
  return DEMO_SCRIPTS.compose;
}

/** A past monitoring run for seeded takes, so the take page has activity to show. */
function monitorRun(take: TakeView): AgentStep[] {
  const th = theme(take.text) ?? THEMES[4];
  const runId = `${take.id}-monitor`;
  const start = Date.parse(take.updatedAt) + 3_600_000;
  const steps: AgentStep[] = [];
  const add = (s: Omit<AgentStep, "id" | "runId" | "seq" | "ts" | "takeId">) => {
    const seq = steps.length;
    steps.push({ id: `${runId}-${seq}`, runId, takeId: take.id, seq, ts: iso(start + seq * 40_000), ...s });
  };
  add({ phase: "monitor", kind: "phase", title: "Checking the evidence", summary: "Scheduled pass over prices and news.", status: "done", durationMs: 9_200 });
  const parentId = steps[0].id;
  add({ phase: "monitor", kind: "tool", parentId, title: "Read prices", summary: `Pyth prices for ${take.legs.map((l) => l.asset).join(", ")}.`, tool: { name: "get_prices" }, status: "done", durationMs: 600 });
  for (const f of th.findings) {
    add({ phase: "monitor", kind: "tool", parentId, title: f.source.startsWith("News") ? "Bought a news item" : "Read a data source", summary: f.text, tool: { name: f.source.startsWith("News") ? "x402_news" : "pyth_price" }, status: "done", durationMs: 900 });
  }
  add({ phase: "monitor", kind: "thinking", parentId, title: "Weighing the findings", summary: "Scored each finding against the assumptions it bears on.", status: "done", durationMs: 2_100 });
  add({ phase: "monitor", kind: "result", parentId, title: "Conviction updated", summary: "Above the trim line: holding.", status: "done", durationMs: 200 });
  return steps;
}

/** Demo counterpart of api.stream*: emits scripted steps over a few seconds, then answers like the plain route. */
export async function demoStream<T>(path: string, body: unknown, handlers: StreamHandlers): Promise<T> {
  const runId = `demo-run-${Date.now()}`;
  const takeId = /^\/takes\/([^/]+)\//.exec(path)?.[1];
  handlers.onRun?.({ runId, takeId: takeId ? decodeURIComponent(takeId) : undefined });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const recorded: AgentStep[] = [];
  const emit = (step: AgentStep) => {
    const i = recorded.findIndex((s) => s.id === step.id);
    if (i >= 0) recorded[i] = step;
    else recorded.push(step);
    handlers.onStep?.(step);
  };
  let seq = 0;
  for (const p of scriptFor(path)) {
    if (handlers.signal?.aborted) throw new DOMException("aborted", "AbortError");
    const phase: AgentStep = { id: `${runId}-${seq}`, runId, seq: seq++, ts: new Date().toISOString(), phase: p.phase, kind: "phase", title: p.title, status: "running" };
    const phaseStart = Date.now();
    emit(phase);
    for (const s of p.steps) {
      if (handlers.signal?.aborted) throw new DOMException("aborted", "AbortError");
      const step: AgentStep = {
        id: `${runId}-${seq}`,
        runId,
        seq: seq++,
        parentId: phase.id,
        ts: new Date().toISOString(),
        phase: p.phase,
        kind: s.kind,
        title: s.title,
        status: "running",
        ...(s.tool ? { tool: { name: s.tool, input: s.input } } : {}),
      };
      emit(step);
      const ms = 300 + Math.random() * 450;
      await wait(ms);
      emit({ ...step, status: "done", summary: s.summary, durationMs: Math.round(ms), ...(s.tool ? { tool: { name: s.tool, input: s.input, output: s.output } } : {}) });
    }
    emit({ ...phase, status: "done", summary: p.summary, durationMs: Date.now() - phaseStart });
  }
  const outcome = await demoRequest<T>(path, { method: "POST", body: JSON.stringify(body ?? {}) });
  const id = (outcome as { take?: { id?: string } }).take?.id;
  if (id) db().activity[id] = [...(db().activity[id] ?? []), ...recorded.map((s) => ({ ...s, takeId: id }))];
  return outcome;
}
