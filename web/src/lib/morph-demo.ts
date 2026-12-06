// Demo morphs (API unreachable): the same routes as src/api/morph-routes.ts over the demo takes in demo.ts. Prices drift on a
// deterministic wave so the tiles move; actions change the demo take the way the real ones would (nothing is real, nothing is sent).
import type { AgentStep, GraphResponse, KillCondition, TakeView } from "./api";
import type { LiveData, LiveLeg, Morph, MorphAction, MorphActionResult, MorphBlock } from "./morph";

interface DemoState {
  revision: number;
  createdAt: string;
  checkIntervalSec: number;
  baseline: Record<string, number>;
}

const states = new Map<string, DemoState>();
const PRESETS = [300, 900, 3_600, 21_600, 86_400, 604_800];

const fail = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967295;
}

function priceOf(asset: string, now: number): number {
  if (/^(USD|DAI)/i.test(asset)) return 1;
  const base = asset === "HBAR" ? 0.052 : asset === "SAUCE" ? 0.021 : asset === "HBARX" ? 0.068 : 5 + hash(asset) * 200;
  const phase = hash(`${asset}:phase`) * Math.PI * 2;
  return base * (1 + 0.035 * Math.sin(now / 90_000 + phase) + 0.012 * Math.sin(now / 17_000 + phase * 3));
}

function describeKill(c: KillCondition): string {
  switch (c.kind) {
    case "priceCross":
      return `${c.pair} ${c.op === "<" ? "falls below" : "rises above"} ${c.level}`;
    case "healthFactorBelow":
      return `${c.market} health factor below ${c.level}`;
    case "timeAfter":
      return `time passes ${new Date(c.unix * 1000).toISOString().slice(0, 10)}`;
    case "drawdownBelow":
      return `drawdown deeper than ${c.bps / 100}%`;
    case "evidence":
      return `conviction drops below ${Math.round(c.convictionBelow * 100)}%`;
  }
}

function stateOf(take: TakeView): DemoState {
  let st = states.get(take.id);
  if (!st) {
    const created = Date.parse(take.createdAt) || Date.now();
    st = { revision: 1, createdAt: new Date(created).toISOString(), checkIntervalSec: 3_600, baseline: Object.fromEntries(take.legs.map((l) => [l.asset, priceOf(l.asset, created)])) };
    states.set(take.id, st);
  }
  return st;
}

function actions(): MorphAction[] {
  return [
    { id: "trim", kind: "trim", label: "Trim", hint: "Unwind part of every open leg through its exit route.", input: { kind: "slider", min: 5, max: 100, step: 5, default: 25 } },
    { id: "set-interval", kind: "setCheckInterval", label: "Check interval", hint: "How often the on-chain rules re-check themselves (each check costs HBAR).", options: PRESETS },
    { id: "exit", kind: "exit", label: "Exit position", confirm: "Exit the whole position through the committed exit routes?" },
    { id: "regenerate", kind: "regenerate", label: "Rebuild panel" },
  ];
}

const usd = (n: number | undefined, signed = false) => {
  if (n === undefined) return "—";
  const abs = Math.abs(n);
  const body = `$${abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: abs >= 1 ? 2 : 4 })}`;
  return n < 0 ? `-${body}` : signed && n > 0 ? `+${body}` : body;
};
const pct = (f: number | undefined, signed = false) => (f === undefined ? "—" : `${signed && f > 0 ? "+" : ""}${(f * 100).toFixed(Math.abs(f) < 0.1 ? 1 : 0)}%`);

function liveOf(take: TakeView, graph: GraphResponse, st: DemoState, steps: readonly AgentStep[] | undefined): LiveData {
  const now = Date.now();
  const open = take.status === "open" || take.status === "partial";
  const ended = take.status === "closed" || take.status === "rejected" || take.status === "expired";
  const legs: LiveLeg[] = take.legs.map((l) => {
    const sign = /borrow|short/i.test(l.action) ? -1 : 1;
    const priceUsd = priceOf(l.asset, now);
    const baselineUsd = st.baseline[l.asset] ?? priceUsd;
    const changePct = priceUsd / baselineUsd - 1;
    const amountUsd = l.amountUsd ?? take.amountUsd * l.weight;
    return { id: l.id, asset: l.asset, venue: l.venue, action: l.action, weight: l.weight, amountUsd, status: l.status, sign, priceUsd, baselineUsd, changePct, pnlUsd: amountUsd * changePct * sign, reason: l.reason, gainsIfRight: l.gainsIfRight };
  });
  const inPlay = legs.filter((l) => l.status !== "exited" && l.status !== "failed");
  const pnlUsd = inPlay.length ? inPlay.reduce((s, l) => s + (l.pnlUsd ?? 0), 0) : undefined;
  const rules = take.killConditions.map((k) => ({ id: k.id, kind: k.condition.kind, text: describeKill(k.condition), enforcement: k.enforcement, status: k.status, ...(k.moduleAddress ? { moduleAddress: k.moduleAddress } : {}) }));
  const moduleAddress = rules.find((r) => r.moduleAddress)?.moduleAddress ?? (open ? "0x7a3c00000000000000000000000000000000c1e1" : undefined);
  const period = st.checkIntervalSec * 1000;
  const last = graph.history.at(-1);
  return {
    asOf: new Date(now).toISOString(),
    status: take.status,
    displayStatus: take.displayStatus,
    network: take.network,
    dryRun: true,
    amountUsd: take.amountUsd,
    ...(take.thesis ? { direction: take.thesis.direction, horizonDays: take.thesis.horizonDays } : {}),
    ...(pnlUsd !== undefined ? { pnlUsd, pnlPct: pnlUsd / take.amountUsd, valueUsd: inPlay.reduce((s, l) => s + (l.amountUsd ?? 0), 0) + pnlUsd } : {}),
    pnlSource: pnlUsd !== undefined ? "estimate" : "none",
    legs,
    legCount: legs.length,
    openLegs: legs.filter((l) => l.status === "open").length,
    conviction: graph.conviction,
    ...(last ? { convictionDelta: last.delta } : {}),
    convictionHistory: graph.history.map((h) => ({ at: h.at, value: h.value })),
    tauTrim: graph.thresholds.tauTrim,
    tauExit: graph.thresholds.tauExit,
    rules,
    activeRules: rules.filter((r) => r.status === "active").length,
    onchainRules: rules.filter((r) => r.enforcement === "onchain").length,
    ...(moduleAddress ? { moduleAddress } : {}),
    checkIntervalSec: st.checkIntervalSec,
    ...(open && moduleAddress ? { nextCheckAt: new Date(Math.ceil(now / period) * period).toISOString() } : {}),
    steps: [...(steps ?? [])]
      .reverse()
      .slice(0, 10)
      .map((s) => ({ id: s.id, kind: s.kind, title: s.title, ...(s.summary ? { summary: s.summary } : {}), status: s.status, ts: s.ts })),
    actions: {
      trim: open ? { enabled: true } : { enabled: false, reason: `nothing to trim while the take is ${take.status}` },
      "set-interval": ended ? { enabled: false, reason: `the take is ${take.status}` } : { enabled: true },
      exit: ended ? { enabled: false, reason: `the take is already ${take.status}` } : { enabled: true },
      regenerate: { enabled: true },
    },
    missing: [],
  };
}

function resolve(blocks: MorphBlock[], live: LiveData): MorphBlock[] {
  // demo morphs are written with their values already in place (the API resolves {{bindings}} the same way)
  return blocks.map((b) => {
    if (b.kind !== "stats") return b;
    return { ...b, items: b.items.map((i) => ({ ...i, tone: i.tone ?? (i.toneFrom ? (((live[i.toneFrom] as number | undefined) ?? 0) > 0 ? "good" : ((live[i.toneFrom] as number | undefined) ?? 0) < 0 ? "bad" : "neutral") : undefined) })) };
  });
}

function every(sec: number): string {
  return sec < 3_600 ? `${Math.round(sec / 60)} min` : sec < 86_400 ? `${sec / 3_600} h` : `${+(sec / 86_400).toFixed(1)} d`;
}

export function demoMorph(take: TakeView, graph: GraphResponse, steps?: readonly AgentStep[]): Morph | null {
  if (take.legs.length === 0) return null;
  const st = stateOf(take);
  const live = liveOf(take, graph, st, steps);
  const factor = take.thesis?.exposures[0]?.factor;
  const title = factor ? `${take.thesis?.direction === "short" ? "Short" : "Long"} ${factor}` : take.text.slice(0, 80);
  const status = take.displayStatus.toUpperCase();
  const acts = actions();
  const card: MorphBlock[] = [
    { kind: "header", title, badge: status, subtitle: `${usd(take.amountUsd)} · ${live.legCount} legs` },
    {
      kind: "stats",
      items: [
        { label: "PnL", value: usd(live.pnlUsd, true), toneFrom: "pnlUsd" },
        { label: "Conviction", value: pct(live.conviction), toneFrom: "convictionDelta" },
        { label: "Rules", value: `${live.activeRules} active`, hint: `${live.onchainRules} on-chain` },
      ],
    },
    { kind: "allocation" },
  ];
  const blocks: MorphBlock[] = [
    { kind: "header", title, subtitle: `${usd(take.amountUsd)} on ${take.network} · ${live.legCount} legs · ${take.thesis?.horizonDays ?? "?"} day horizon`, badge: status },
    {
      kind: "stats",
      items: [
        { label: "Value", value: usd(live.valueUsd), hint: `of ${usd(take.amountUsd)}` },
        { label: "PnL", value: usd(live.pnlUsd, true), hint: `${pct(live.pnlPct, true)} · estimate`, toneFrom: "pnlUsd" },
        { label: "Conviction", value: pct(live.conviction), hint: `trim < ${pct(live.tauTrim)} · exit < ${pct(live.tauExit)}`, toneFrom: "convictionDelta" },
        { label: "Next check", value: live.nextCheckAt ? `in ${Math.max(1, Math.round((Date.parse(live.nextCheckAt) - Date.now()) / 60_000))} min` : "—", hint: `every ${every(st.checkIntervalSec)}` },
      ],
    },
    { kind: "allocation", title: "Allocation" },
    { kind: "legs", title: "Legs", columns: ["venue", "weight", "price", "change", "pnl", "status"], showReasons: true },
    { kind: "sparkline", title: "Conviction", series: "conviction", showThresholds: true },
    { kind: "rules", title: "Kill conditions", showModule: true },
    ...(take.thesis?.assumptions.length ? [{ kind: "text" as const, text: `Holds while: ${take.thesis.assumptions.slice(0, 3).join(" · ")}`, tone: "info" as const }] : []),
    { kind: "actions", ids: acts.map((a) => a.id) },
    { kind: "activity", title: "Agent activity", limit: 5 },
  ];
  return {
    v: 1,
    takeId: take.id,
    userId: "default",
    generator: "template",
    revision: st.revision,
    createdAt: st.createdAt,
    updatedAt: new Date().toISOString(),
    baseline: { at: st.createdAt, prices: st.baseline },
    state: { checkIntervalSec: st.checkIntervalSec },
    title,
    summary: take.text,
    tone: take.thesis?.direction === "short" ? "info" : "brand",
    card: { blocks: resolve(card, live) },
    blocks: resolve(blocks, live),
    actions: acts,
    pulses: [
      { id: "status", every: 15 },
      { id: "prices", every: 15 },
    ],
    live,
    resolved: true,
  };
}

/** demoRequest's /takes/:id/morph[/...] routes. `rest` is the path after "morph". */
export function demoMorphRoute(take: TakeView, graph: () => GraphResponse, rest: string[], method: string, body: Record<string, unknown>, steps?: readonly AgentStep[]): unknown {
  if (rest.length === 0 && method === "GET") return { morph: demoMorph(take, graph(), steps) };
  if (method !== "POST") throw fail(404, "not_found", "Not found.");
  const st = stateOf(take);
  if (rest[0] === "regenerate") {
    st.revision += 1;
    return { morph: demoMorph(take, graph(), steps) };
  }
  if (rest[0] !== "actions" || !rest[1]) throw fail(404, "not_found", "Not found.");
  const before = demoMorph(take, graph(), steps);
  if (!before) throw fail(409, "conflict", "this take has no morph yet (no basket)");
  const action = before.actions.find((a) => a.id === rest[1]);
  if (!action) throw fail(404, "not_found", `morph action ${rest[1]} not found`);
  const available = before.live.actions[action.id];
  if (available && !available.enabled) throw fail(409, "conflict", available.reason ?? "action unavailable");
  const value = typeof body.value === "number" ? body.value : undefined;
  let result: MorphActionResult;
  switch (action.kind) {
    case "trim": {
      const p = value ?? action.input.default;
      if (p < action.input.min || p > action.input.max) throw fail(400, "validation_error", `trim must be between ${action.input.min}% and ${action.input.max}%`);
      take.legs = take.legs.map((l) => ({ ...l, amountUsd: (l.amountUsd ?? take.amountUsd * l.weight) * (1 - p / 100) }));
      if (p >= 100) {
        take.status = "closed";
        take.displayStatus = "closed";
        take.legs = take.legs.map((l) => ({ ...l, status: l.status === "open" ? "exited" : l.status }));
      } else {
        take.status = "partial";
        take.displayStatus = "partial";
      }
      result = { actionId: action.id, kind: "trim", dryRun: true, status: take.status, message: `Simulated a ${p}% trim of every open leg (demo data: nothing was sent).` };
      break;
    }
    case "exit": {
      if (body.confirm !== true) throw fail(400, "validation_error", "exit needs confirm: true");
      take.status = take.status === "draft" ? "rejected" : "closed";
      take.displayStatus = take.status;
      take.closedAt = new Date().toISOString();
      take.legs = take.legs.map((l) => ({ ...l, status: l.status === "open" ? "exited" : l.status }));
      result = { actionId: action.id, kind: "exit", dryRun: true, status: take.status, message: "Simulated the exit through the committed exit routes (demo data: nothing was sent)." };
      break;
    }
    case "setCheckInterval": {
      if (value === undefined || !action.options.includes(value)) throw fail(400, "validation_error", "pick one of the offered check intervals");
      st.checkIntervalSec = value;
      st.revision += 1;
      result = { actionId: action.id, kind: "setCheckInterval", dryRun: true, message: `Rules now check every ${every(value)}.` };
      break;
    }
    case "regenerate":
      st.revision += 1;
      result = { actionId: action.id, kind: "regenerate", dryRun: true, message: "Rebuilt the panel (template layout)." };
      break;
  }
  return { morph: demoMorph(take, graph(), steps), result };
}
