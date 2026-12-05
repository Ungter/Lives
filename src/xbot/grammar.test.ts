import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_AMOUNT_USD,
  MAX_PRICE,
  MAX_TRIM_PCT,
  MIN_AMOUNT_USD,
  MIN_PRICE,
  MIN_TRIM_PCT,
  commandText,
  formatCommand,
  parseCommand,
  type XCommand,
} from "./grammar.js";

const ok = (text: string): XCommand => {
  const r = parseCommand(text);
  if (!r.ok) throw new Error(`expected "${text}" to parse, got ${r.reason}: ${r.message}`);
  return r.command;
};
const bad = (text: string) => {
  const r = parseCommand(text);
  if (r.ok) throw new Error(`expected "${text}" to be rejected, got ${JSON.stringify(r.command)}`);
  return r;
};

describe("grammar: valid forms", () => {
  it("in / fade", () => {
    expect(ok("in 50")).toEqual({ kind: "in", amountUsd: 50 });
    expect(ok("fade 12.5")).toEqual({ kind: "fade", amountUsd: 12.5 });
    expect(ok("IN $50")).toEqual({ kind: "in", amountUsd: 50 });
    expect(ok("in 50 usd")).toEqual({ kind: "in", amountUsd: 50 });
    expect(ok("in 50USDC")).toEqual({ kind: "in", amountUsd: 50 });
    expect(ok("in 50$")).toEqual({ kind: "in", amountUsd: 50 });
    expect(ok("  in   50  ")).toEqual({ kind: "in", amountUsd: 50 });
    expect(ok("in 50.")).toEqual({ kind: "in", amountUsd: 50 });
    expect(ok("in 50!")).toEqual({ kind: "in", amountUsd: 50 });
  });

  it("if <ASSET> <op> <price>, in <amount>", () => {
    expect(ok("if HBAR < 0.05, in 50")).toEqual({ kind: "if", asset: "HBAR", op: "<", price: 0.05, amountUsd: 50 });
    expect(ok("if hbar>0.2 in 25")).toEqual({ kind: "if", asset: "HBAR", op: ">", price: 0.2, amountUsd: 25 });
    expect(ok("if BTC > $100000, in $1000")).toEqual({ kind: "if", asset: "BTC", op: ">", price: 100000, amountUsd: 1000 });
    expect(ok("if SAUCE < 0.00000123 , in 10")).toEqual({ kind: "if", asset: "SAUCE", op: "<", price: 0.00000123, amountUsd: 10 });
  });

  it("exit / status / trim with an optional take reference", () => {
    expect(ok("exit")).toEqual({ kind: "exit" });
    expect(ok("status")).toEqual({ kind: "status" });
    expect(ok("exit 0xABCDEF12")).toEqual({ kind: "exit", take: "0xabcdef12" });
    expect(ok("status 0x" + "a".repeat(64))).toEqual({ kind: "status", take: "0x" + "a".repeat(64) });
    expect(ok("trim 25")).toEqual({ kind: "trim", pct: 25 });
    expect(ok("trim 25%")).toEqual({ kind: "trim", pct: 25 });
    expect(ok("trim 12.5 % 0xabcdef12")).toEqual({ kind: "trim", pct: 12.5, take: "0xabcdef12" });
  });

  it("ignores the leading @handles (reply chain and the bot's own) and decodes X's HTML escapes", () => {
    expect(ok("@alice @bob @livingtakes in 50")).toEqual({ kind: "in", amountUsd: 50 });
    expect(ok("@livingtakes if HBAR &lt; 0.05, in 50")).toEqual({ kind: "if", asset: "HBAR", op: "<", price: 0.05, amountUsd: 50 });
    expect(ok("@livingtakes if HBAR &gt; 0.05, in 50")).toMatchObject({ op: ">" });
  });

  it("normalizes width variants and zero-width characters", () => {
    expect(ok("ｉｎ ５０")).toEqual({ kind: "in", amountUsd: 50 });
    expect(ok("i\u200bn 50")).toEqual({ kind: "in", amountUsd: 50 });
  });
});

describe("grammar: rejected", () => {
  it("ordinary chatter is not an attempt (no usage reply)", () => {
    for (const text of ["", "@livingtakes", "@livingtakes gm", "great take!", "buy now", "inn 50"]) {
      const r = bad(text);
      expect(r.attempted).toBe(false);
    }
  });

  it("our verbs with a bad shape are attempts (usage reply)", () => {
    const cases = [
      "in",
      "in abc",
      "in 50 and more words",
      "in 1e3",
      "in -5",
      "in +5",
      "in 5,000",
      "in 5.123",
      "in 50 eur",
      "fade",
      "fade 0x10",
      "if HBAR 0.05, in 50",
      "if HBAR <= 0.05, in 50",
      "if HBAR < 0.05",
      "if HBAR < , in 50",
      "if 1HBAR < 0.05, in 50",
      "if HBAR < 0.05, in",
      "if HBAR < 0.05, fade 50",
      "exit now",
      "exit 0x12",
      "exit abcdef12",
      "status 0xzzzzzz",
      "exit 0x" + "a".repeat(65),
      "trim",
      "trim abc",
      "trim 25 percent",
      "trim 25 0x12",
      "trim -5",
    ];
    for (const text of cases) {
      const r = bad(text);
      expect(r.attempted, text).toBe(true);
    }
  });

  it("enforces amount, price and pct bounds", () => {
    expect(bad("in 0").reason).toBe("amount_out_of_bounds");
    expect(bad("in 0.99").reason).toBe("amount_out_of_bounds");
    expect(ok(`in ${MIN_AMOUNT_USD}`)).toEqual({ kind: "in", amountUsd: MIN_AMOUNT_USD });
    expect(ok(`in ${MAX_AMOUNT_USD}`)).toEqual({ kind: "in", amountUsd: MAX_AMOUNT_USD });
    expect(bad(`in ${MAX_AMOUNT_USD + 1}`).reason).toBe("amount_out_of_bounds");
    expect(bad("fade 0").reason).toBe("amount_out_of_bounds");
    expect(bad("if HBAR < 0, in 50").reason).toBe("price_out_of_bounds");
    expect(bad("if HBAR < 0.000000001, in 50").reason).toBe("bad_syntax"); // more than 8 decimals
    expect(bad(`if HBAR < ${MAX_PRICE + 1}, in 50`).reason).toBe("price_out_of_bounds");
    expect(ok("if HBAR < 0.00000001, in 50")).toMatchObject({ price: MIN_PRICE });
    expect(bad("if HBAR < 0.05, in 0").reason).toBe("amount_out_of_bounds");
    expect(bad("trim 0").reason).toBe("pct_out_of_bounds");
    expect(bad("trim 0.5").reason).toBe("pct_out_of_bounds");
    expect(ok(`trim ${MIN_TRIM_PCT}`)).toEqual({ kind: "trim", pct: MIN_TRIM_PCT });
    expect(ok(`trim ${MAX_TRIM_PCT}`)).toEqual({ kind: "trim", pct: MAX_TRIM_PCT });
    expect(bad("trim 101").reason).toBe("pct_out_of_bounds");
    expect(bad("trim 1000").reason).toBe("bad_syntax");
  });

  it("never lets text after the command through (no smuggled second command)", () => {
    expect(parseCommand("in 50 exit").ok).toBe(false);
    expect(parseCommand("in 50\nexit").ok).toBe(false);
    expect(parseCommand("in 50; in 60").ok).toBe(false);
    expect(parseCommand("exit\ntrim 50").ok).toBe(false);
  });

  it("handles very long input without throwing", () => {
    expect(parseCommand("in " + "9".repeat(10_000)).ok).toBe(false);
    expect(parseCommand("a".repeat(100_000)).ok).toBe(false);
    expect(commandText("@a @b @c")).toBe("");
  });
});

// --- properties ------------------------------------------------------------------------------------------------------------------

const cents = fc.integer({ min: MIN_AMOUNT_USD * 100, max: MAX_AMOUNT_USD * 100 }).map((c) => c / 100);
const pct = fc.integer({ min: MIN_TRIM_PCT * 100, max: MAX_TRIM_PCT * 100 }).map((c) => c / 100);
const price = fc.integer({ min: 0, max: 8 }).chain((d) => {
  const scale = 10 ** d;
  const lo = Math.max(1, Math.ceil(MIN_PRICE * scale));
  const hi = Math.min(Math.floor(MAX_PRICE * scale), 9e14);
  return fc.integer({ min: lo, max: Math.max(lo, hi) }).map((m) => m / scale);
});
const asset = fc.stringMatching(/^[A-Z][A-Z0-9]{0,11}$/);
const take = fc.option(fc.stringMatching(/^0x[0-9a-f]{6,64}$/), { nil: undefined });

const command: fc.Arbitrary<XCommand> = fc.oneof(
  cents.map((amountUsd) => ({ kind: "in" as const, amountUsd })),
  cents.map((amountUsd) => ({ kind: "fade" as const, amountUsd })),
  fc.record({ asset, op: fc.constantFrom("<" as const, ">" as const), price, amountUsd: cents }).map((r) => ({ kind: "if" as const, ...r })),
  take.map((t) => ({ kind: "exit" as const, ...(t ? { take: t } : {}) })),
  take.map((t) => ({ kind: "status" as const, ...(t ? { take: t } : {}) })),
  take.map((t) => ({ kind: "confirm" as const, ...(t ? { take: t } : {}) })),
  fc.record({ pct, take }).map((r) => ({ kind: "trim" as const, pct: r.pct, ...(r.take ? { take: r.take } : {}) })),
);

describe("grammar: properties", () => {
  it("valid commands round-trip through the canonical text", () => {
    fc.assert(
      fc.property(command, (c) => {
        const text = formatCommand(c);
        const parsed = parseCommand(text);
        expect(parsed).toEqual({ ok: true, command: c });
        // formatting is a fixed point
        expect(formatCommand((parsed as { command: XCommand }).command)).toBe(text);
      }),
      { numRuns: 500 },
    );
  });

  it("round-trips behind a reply-chain prefix and in other cases", () => {
    fc.assert(
      fc.property(command, fc.array(fc.stringMatching(/^[A-Za-z0-9_]{1,15}$/), { maxLength: 4 }), fc.boolean(), (c, handles, upper) => {
        const prefix = handles.map((h) => `@${h} `).join("");
        const text = prefix + (upper ? formatCommand(c).toUpperCase() : formatCommand(c));
        const parsed = parseCommand(text);
        // upper-casing a take reference keeps it valid; hex is case-insensitive
        expect(parsed).toEqual({ ok: true, command: c });
      }),
      { numRuns: 300 },
    );
  });

  it("never throws, and every accepted command satisfies the bounds", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 80 }), fc.string({ unit: "binary", maxLength: 60 }), command.map(formatCommand).chain((t) => fc.string({ maxLength: 6 }).map((s) => t + s))), (text) => {
        const r = parseCommand(text);
        if (!r.ok) return;
        const c = r.command;
        if (c.kind === "in" || c.kind === "fade") expect(c.amountUsd >= MIN_AMOUNT_USD && c.amountUsd <= MAX_AMOUNT_USD).toBe(true);
        if (c.kind === "if") {
          expect(c.amountUsd >= MIN_AMOUNT_USD && c.amountUsd <= MAX_AMOUNT_USD).toBe(true);
          expect(c.price >= MIN_PRICE && c.price <= MAX_PRICE).toBe(true);
          expect(/^[A-Z][A-Z0-9]{0,11}$/.test(c.asset)).toBe(true);
        }
        if (c.kind === "trim") expect(c.pct >= MIN_TRIM_PCT && c.pct <= MAX_TRIM_PCT).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });

  it("out-of-range amounts and pcts are always rejected", () => {
    fc.assert(
      fc.property(fc.integer({ min: MAX_AMOUNT_USD + 1, max: 9_999_999 }), (n) => {
        expect(parseCommand(`in ${n}`).ok).toBe(false);
        expect(parseCommand(`fade ${n}`).ok).toBe(false);
      }),
    );
    fc.assert(
      fc.property(fc.integer({ min: 0, max: MIN_AMOUNT_USD - 1 }), (n) => {
        expect(parseCommand(`in ${n}`).ok).toBe(false);
      }),
    );
    fc.assert(
      fc.property(fc.integer({ min: MAX_TRIM_PCT + 1, max: 999 }), (n) => {
        expect(parseCommand(`trim ${n}`).ok).toBe(false);
      }),
    );
  });

  it("text without one of our verbs is never an attempt", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }).filter((s) => !/^\s*(?:@\w{1,15}\s+)*(in|fade|if|exit|status|trim|confirm)\b/i.test(s.normalize("NFKC"))), (text) => {
        const r = parseCommand(text);
        if (!r.ok) expect(r.attempted).toBe(false);
      }),
      { numRuns: 500 },
    );
  });
});
