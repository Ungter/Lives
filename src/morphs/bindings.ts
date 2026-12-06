// Server-side resolution of a morph's {{bindings}} over its LiveData. Pure: no code is ever evaluated, only the fixed paths and
// filters of schema.ts. A missing value renders as "—" unless a `default:` filter gives something else.
import { BINDING_RE, parseBinding, type LiveData, type Morph, type MorphBlock, type ResolvedMorph } from "./schema.js";

const DASH = "—";

function read(live: LiveData, path: string): unknown {
  let cur: unknown = live;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const usd = (n: number) => {
          const abs = Math.abs(n);
          const [min, max] = abs >= 1000 ? [0, 0] : abs >= 1 ? [2, 2] : [2, 4];
          return `${n < 0 ? "-" : ""}$${abs.toLocaleString("en-US", { minimumFractionDigits: min, maximumFractionDigits: max })}`;
        };

export function formatDuration(sec: number): string {
  if (!Number.isFinite(sec)) return DASH;
  const s = Math.round(Math.abs(sec));
  if (s < 60) return `${s} s`;
  if (s < 3_600) return `${Math.round(s / 60)} min`;
  if (s < 86_400) return `${+(s / 3_600).toFixed(1)} h`;
  if (s < 7 * 86_400 || s % (7 * 86_400) !== 0) return `${+(s / 86_400).toFixed(1)} d`;
  return `${s / (7 * 86_400)} wk`;
}

function ago(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return DASH;
  const diff = (now - t) / 1000;
  return diff >= 0 ? `${formatDuration(diff)} ago` : `in ${formatDuration(-diff)}`;
}

function applyFilter(value: unknown, name: string, arg: string | undefined, now: number): unknown {
  if (name === "default") return value === undefined || value === null || value === "" ? (arg ?? "") : value;
  if (value === undefined || value === null) return undefined;
  const n = typeof value === "number" ? value : Number.NaN;
  switch (name) {
    case "usd":
      return Number.isFinite(n) ? usd(n) : undefined;
    case "signedUsd":
      return Number.isFinite(n) ? `${n > 0 ? "+" : ""}${usd(n)}` : undefined;
    case "pct":
      return Number.isFinite(n) ? `${+(n * 100).toFixed(Math.abs(n) < 0.1 ? 1 : 0)}%` : undefined;
    case "signedPct":
      return Number.isFinite(n) ? `${n > 0 ? "+" : ""}${(n * 100).toFixed(2)}%` : undefined;
    case "num":
      return Number.isFinite(n) ? +n.toFixed(Math.max(0, Math.min(8, Number(arg ?? 2) || 0))) : undefined;
    case "int":
      return Number.isFinite(n) ? Math.round(n) : undefined;
    case "duration":
      return Number.isFinite(n) ? formatDuration(n) : undefined;
    case "ago":
      return typeof value === "string" ? ago(value, now) : undefined;
    case "date":
      return typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString().slice(0, 16).replace("T", " ") + " UTC" : undefined;
    case "plural": {
      if (!Number.isFinite(n)) return undefined;
      const [one = "item", many = `${one}s`] = (arg ?? "item").split(":");
      return `${n} ${n === 1 ? one : many}`;
    }
    case "upper":
      return String(value).toUpperCase();
    case "lower":
      return String(value).toLowerCase();
    case "short": {
      const s = String(value);
      return s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
    }
    case "truncate": {
      const max = Math.max(1, Number(arg ?? 40) || 40);
      const s = String(value);
      return s.length > max ? `${s.slice(0, max - 1)}…` : s;
    }
    default:
      return undefined; // unknown filter: the hole is empty (validation keeps these out of stored morphs)
  }
}

/** Resolves every {{binding}} of one template. */
export function resolveTemplate(text: string, live: LiveData, now = Date.parse(live.asOf)): string {
  return text.replace(BINDING_RE, (_m, inner: string) => {
    const { path, filters } = parseBinding(inner);
    let value: unknown = read(live, path);
    for (const f of filters) value = applyFilter(value, f.name, f.arg, now);
    if (value === undefined || value === null || value === "") return DASH;
    if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(+value.toFixed(4));
    return String(value);
  });
}

function resolveBlock(block: MorphBlock, live: LiveData): MorphBlock {
  const r = (s: string) => resolveTemplate(s, live);
  switch (block.kind) {
    case "header":
      return { ...block, title: r(block.title), ...(block.subtitle !== undefined ? { subtitle: r(block.subtitle) } : {}), ...(block.badge !== undefined ? { badge: r(block.badge) } : {}) };
    case "stats":
      return {
        ...block,
        items: block.items.map((item) => {
          const signed = item.toneFrom ? live[item.toneFrom] : undefined;
          const tone = item.tone ?? (typeof signed === "number" ? (signed > 0 ? "good" : signed < 0 ? "bad" : "neutral") : undefined);
          return { ...item, value: r(item.value), ...(item.hint !== undefined ? { hint: r(item.hint) } : {}), ...(tone ? { tone } : {}) };
        }),
      };
    case "text":
      return { ...block, text: r(block.text) };
    default:
      return block;
  }
}

/** The morph with every binding resolved against `live`. */
export function resolveMorph(morph: Morph, live: LiveData): ResolvedMorph {
  return {
    ...morph,
    card: { blocks: morph.card.blocks.map((b) => resolveBlock(b, live)) },
    blocks: morph.blocks.map((b) => resolveBlock(b, live)),
    live,
    resolved: true,
  };
}
