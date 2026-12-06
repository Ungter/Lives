// Number / time formatting for the morph renderer (the API resolves bound text; these format the raw live values tables and charts use).
export const DASH = "—";

export function usd(n: number | undefined, signed = false): string {
  if (n === undefined || !Number.isFinite(n)) return DASH;
  const abs = Math.abs(n);
  const [min, max] = abs >= 1000 ? [0, 0] : abs >= 1 ? [2, 2] : [2, 4];
  const body = `$${abs.toLocaleString("en-US", { minimumFractionDigits: min, maximumFractionDigits: max })}`;
  return n < 0 ? `-${body}` : signed && n > 0 ? `+${body}` : body;
}

export function pct(f: number | undefined, signed = false, digits = 1): string {
  if (f === undefined || !Number.isFinite(f)) return DASH;
  const v = (f * 100).toFixed(digits);
  return `${signed && f > 0 ? "+" : ""}${v}%`;
}

export function duration(sec: number): string {
  if (sec < 3_600) return `${Math.round(sec / 60)} min`;
  if (sec < 86_400) return `${+(sec / 3_600).toFixed(1)} h`;
  if (sec % 604_800 === 0) return sec === 604_800 ? "1 week" : `${sec / 604_800} weeks`;
  return sec === 86_400 ? "1 day" : `${+(sec / 86_400).toFixed(1)} days`;
}

export function ago(iso: string | undefined, now = Date.now()): string {
  if (!iso) return DASH;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return DASH;
  const diff = Math.round((now - t) / 1000);
  const abs = Math.abs(diff);
  const text = abs < 60 ? `${abs}s` : abs < 3_600 ? `${Math.round(abs / 60)}m` : abs < 86_400 ? `${Math.round(abs / 3_600)}h` : `${Math.round(abs / 86_400)}d`;
  return diff >= 0 ? `${text} ago` : `in ${text}`;
}

export function shortAddress(a: string): string {
  return a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

export const toneOf = (n: number | undefined): "good" | "bad" | "neutral" => (n === undefined || n === 0 || !Number.isFinite(n) ? "neutral" : n > 0 ? "good" : "bad");
