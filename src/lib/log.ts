// Structured logger that redacts secrets: sensitive keys, 32-byte hex keys, API-key shapes and bearer tokens.
const SENSITIVE_KEY = /(private|secret|password|passphrase|mnemonic|api[-_]?key|authorization|auth[-_]?token|access[-_]?token|bearer|_key$|^key$|signature)/i;
// 64-hex strings are NOT pattern-redacted: tx hashes, take IDs and sha256 hashes look identical to private keys.
// Real key material is redacted by value through registerSecrets() (called by config/env.ts) and by key name.
const secrets = new Set<string>();

/** Registers exact secret values (and their 0x-stripped form) to be masked wherever they appear in logs. */
export function registerSecrets(values: Iterable<string | undefined>): void {
  for (const value of values) {
    if (!value || value.length < 8) continue;
    secrets.add(value);
    if (/^0x/i.test(value)) secrets.add(value.slice(2));
  }
}

const VALUE_PATTERNS: [RegExp, string][] = [
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted:api-key]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]"],
  [/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+(@)/gi, "$1[redacted]$2"],
  [/([?&](?:api[-_]?key|key|token|secret)=)[^&\s]+/gi, "$1[redacted]"],
];

export function redactString(text: string): string {
  let out = text;
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join("[redacted]");
  for (const [pattern, replacement] of VALUE_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Deep copy with sensitive keys and secret-looking values replaced. Safe on cycles and Errors. */
export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactString(value);
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (depth > 8) return "[depth]";
  if (seen.has(value)) return "[cycle]";
  seen.add(value);
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message), stack: value.stack ? redactString(value.stack) : undefined };
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) && v !== undefined && v !== null ? "[redacted]" : redact(v, depth + 1, seen);
  }
  return out;
}

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export interface LogRecord {
  level: Exclude<LogLevel, "silent">;
  scope: string;
  msg: string;
  ts: string;
  data?: unknown;
}

export interface Logger {
  debug(msg: string, data?: unknown): void;
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
  child(scope: string): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Receives already-redacted records. Default: one JSON line per record on stderr. */
  sink?: (record: LogRecord) => void;
}

function defaultLevel(): LogLevel {
  const raw = process.env.LOG_LEVEL?.toLowerCase();
  return raw && raw in ORDER ? (raw as LogLevel) : process.env.VITEST ? "silent" : "info";
}

export function createLogger(scope: string, options: LoggerOptions = {}): Logger {
  const level = options.level ?? defaultLevel();
  const sink = options.sink ?? ((r: LogRecord) => process.stderr.write(`${JSON.stringify(r)}\n`));
  const emit = (lvl: LogRecord["level"], msg: string, data?: unknown) => {
    if (ORDER[lvl] < ORDER[level]) return;
    const record: LogRecord = { level: lvl, scope, msg: redactString(msg), ts: new Date().toISOString() };
    if (data !== undefined) record.data = redact(data);
    sink(record);
  };
  return {
    debug: (m, d) => emit("debug", m, d),
    info: (m, d) => emit("info", m, d),
    warn: (m, d) => emit("warn", m, d),
    error: (m, d) => emit("error", m, d),
    child: (s) => createLogger(`${scope}:${s}`, options),
  };
}

export const log = createLogger("lives");
