// X bot command grammar (PROPOSAL 6.1). Parsed by code, never by the LLM: the amount, the command and the take reference of a
// mention always come from here. The only free text that reaches a model is the referenced post's content, never the command line.
//
//   in <amount>        fade <amount>       if <ASSET> <op> <price>, in <amount>
//   exit [take]        status [take]       trim <pct> [take]
//   confirm [take]     acknowledges the Skeptic's objections on a take that is waiting for it
//
// <amount> is USD: `50`, `$50`, `12.5`, `50 usd`, `50usdc` (max 2 decimals). <pct> is `25` or `25%`. [take] is a take id or a prefix of it (0x + 6..64 hex).
// Anything else (extra words, exponents, negative or out-of-range numbers, unknown verbs) is rejected, never guessed.

export const MIN_AMOUNT_USD = 1;
export const MAX_AMOUNT_USD = 1_000_000;
export const MIN_TRIM_PCT = 1;
export const MAX_TRIM_PCT = 100;
export const MIN_PRICE = 0.000_000_01;
export const MAX_PRICE = 1_000_000_000;

export type XCommand =
  | { kind: "in"; amountUsd: number }
  | { kind: "fade"; amountUsd: number }
  | { kind: "if"; asset: string; op: "<" | ">"; price: number; amountUsd: number }
  | { kind: "exit"; take?: string }
  | { kind: "status"; take?: string }
  | { kind: "trim"; pct: number; take?: string }
  | { kind: "confirm"; take?: string };

export type ParseFailureReason = "empty" | "unknown_command" | "bad_syntax" | "amount_out_of_bounds" | "pct_out_of_bounds" | "price_out_of_bounds";

export type ParseResult =
  | { ok: true; command: XCommand }
  | {
      ok: false;
      reason: ParseFailureReason;
      /** True when the text starts with one of our verbs (worth a usage reply); false for ordinary chatter that mentions the bot. */
      attempted: boolean;
      message: string;
    };

export const USAGE = "Commands: in <usd> | fade <usd> | if <ASSET> <op> <price>, in <usd> | exit [take] | status [take] | trim <pct> [take] | confirm [take]";

const VERBS = new Set(["in", "fade", "if", "exit", "status", "trim", "confirm"]);

const INVISIBLE = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;
const USD = String.raw`\$?\s?(\d{1,7}(?:\.\d{1,2})?)(?:\s?(?:usd|usdc|\$))?`;
const PRICE = String.raw`\$?(\d{1,10}(?:\.\d{1,8})?)`;
const PCT = String.raw`(\d{1,3}(?:\.\d{1,2})?)\s?%?`;
const TAKE = String.raw`(0x[0-9a-f]{6,64})`;

const RE_IN = new RegExp(String.raw`^(in|fade)\s+${USD}$`);
const RE_IF = new RegExp(String.raw`^if\s+([a-z][a-z0-9]{0,11})\s*(<|>)\s*${PRICE}\s*,?\s+in\s+${USD}$`);
const RE_REF = new RegExp(String.raw`^(exit|status|confirm)(?:\s+${TAKE})?$`);
const RE_TRIM = new RegExp(String.raw`^trim\s+${PCT}(?:\s+${TAKE})?$`);

/** X returns tweet text HTML-escaped (`&lt;`, `&gt;`, `&amp;`). */
export function decodeEntities(text: string): string {
  return text.replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&amp;/gi, "&");
}

/** Leading @handles (the reply chain prefix and the bot's own handle) are not part of the command. */
export function stripLeadingMentions(text: string): string {
  return text.replace(/^(?:\s*@\w{1,15})+/, "");
}

/** Text of a mention reduced to the candidate command line. */
export function commandText(raw: string): string {
  const decoded = decodeEntities(raw.normalize("NFKC").replace(INVISIBLE, ""));
  return stripLeadingMentions(decoded)
    .replace(/\s+/g, " ")
    .replace(/[\s.!]+$/, "")
    .trim()
    .toLowerCase();
}

const fail = (reason: ParseFailureReason, attempted: boolean, message: string): ParseResult => ({ ok: false, reason, attempted, message });

function amountOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

const amountOk = (n: number): boolean => n >= MIN_AMOUNT_USD && n <= MAX_AMOUNT_USD;

/** Parses the text of a mention (the whole tweet text, leading @handles allowed). Never throws. */
export function parseCommand(raw: string): ParseResult {
  const text = commandText(raw);
  if (text.length === 0) return fail("empty", false, "no command");
  if (text.length > 120) return fail("bad_syntax", VERBS.has(text.split(" ", 1)[0] ?? ""), "command too long");
  const verb = text.split(" ", 1)[0] ?? "";
  if (!VERBS.has(verb)) return fail("unknown_command", false, `unknown command "${verb.slice(0, 20)}"`);

  if (verb === "in" || verb === "fade") {
    const m = RE_IN.exec(text);
    if (!m) return fail("bad_syntax", true, `expected: ${verb} <usd>`);
    const amountUsd = amountOf(m[2]);
    if (amountUsd === undefined || !amountOk(amountUsd)) return fail("amount_out_of_bounds", true, `amount must be between $${MIN_AMOUNT_USD} and $${MAX_AMOUNT_USD}`);
    return { ok: true, command: { kind: verb, amountUsd } };
  }

  if (verb === "if") {
    const m = RE_IF.exec(text);
    if (!m) return fail("bad_syntax", true, "expected: if <ASSET> <op> <price>, in <usd> (op is < or >)");
    const price = amountOf(m[3]);
    const amountUsd = amountOf(m[4]);
    if (price === undefined || price < MIN_PRICE || price > MAX_PRICE) return fail("price_out_of_bounds", true, "price out of range");
    if (amountUsd === undefined || !amountOk(amountUsd)) return fail("amount_out_of_bounds", true, `amount must be between $${MIN_AMOUNT_USD} and $${MAX_AMOUNT_USD}`);
    return { ok: true, command: { kind: "if", asset: (m[1] as string).toUpperCase(), op: m[2] as "<" | ">", price, amountUsd } };
  }

  if (verb === "exit" || verb === "status" || verb === "confirm") {
    const m = RE_REF.exec(text);
    if (!m) return fail("bad_syntax", true, `expected: ${verb} [take]`);
    return { ok: true, command: { kind: verb, ...(m[2] ? { take: m[2] } : {}) } as XCommand };
  }

  const m = RE_TRIM.exec(text);
  if (!m) return fail("bad_syntax", true, "expected: trim <pct> [take]");
  const pct = amountOf(m[1]);
  if (pct === undefined || pct < MIN_TRIM_PCT || pct > MAX_TRIM_PCT) return fail("pct_out_of_bounds", true, `pct must be between ${MIN_TRIM_PCT} and ${MAX_TRIM_PCT}`);
  return { ok: true, command: { kind: "trim", pct, ...(m[2] ? { take: m[2] } : {}) } };
}

/** Decimal text without exponent, trailing zeros trimmed. */
function num(n: number, decimals: number): string {
  const text = n.toFixed(decimals);
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

/** Canonical text of a command; `parseCommand(formatCommand(c))` returns `c` for every valid command. */
export function formatCommand(command: XCommand): string {
  switch (command.kind) {
    case "in":
    case "fade":
      return `${command.kind} ${num(command.amountUsd, 2)}`;
    case "if":
      return `if ${command.asset} ${command.op} ${num(command.price, 8)}, in ${num(command.amountUsd, 2)}`;
    case "exit":
    case "status":
    case "confirm":
      return command.take ? `${command.kind} ${command.take}` : command.kind;
    case "trim":
      return `trim ${num(command.pct, 2)}${command.take ? ` ${command.take}` : ""}`;
  }
}
