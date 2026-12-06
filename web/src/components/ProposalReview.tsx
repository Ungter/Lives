"use client";

import { motion, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";
import type { KillCondition, Leg, SkepticObjection, SkepticView, TakeView } from "@/lib/api";
import { EASE_OUT, SPRING_LAYOUT } from "@/lib/ease";
import { formatPct, formatUsd } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Short headline for a kill condition, the way the landing's exit rules show them ("−20%", "Mar 31", "<20%"). */
export function ruleHeadline(c: KillCondition): { big: string; text: string } {
  switch (c.kind) {
    case "drawdownBelow": {
      const pct = (c.bps / 100).toFixed(c.bps % 100 === 0 ? 0 : 1);
      return { big: `−${pct}%`, text: `Basket drops ${pct}%` };
    }
    case "timeAfter": {
      const d = new Date(c.unix * 1000);
      return { big: d.toLocaleDateString("en-US", { month: "short", day: "numeric" }), text: `${d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })} passes` };
    }
    case "evidence":
      return { big: `<${Math.round(c.convictionBelow * 100)}%`, text: `Conviction under ${Math.round(c.convictionBelow * 100)}%` };
    case "priceCross":
      return { big: `${c.op}${c.level}`, text: `${c.pair} ${c.op === "<" ? "falls below" : "rises above"} ${c.level}` };
    case "healthFactorBelow":
      return { big: `HF<${c.level}`, text: `${c.market} health factor below ${c.level}` };
  }
}

const label = "font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground";

/** A paper panel with a [ bracket ] title, the app's card. */
export function Panel({ title, aside, children, className }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("border border-line bg-panel p-5 shadow-[var(--shadow)]", className)}>
      {(title || aside) && (
        <header className="mb-3.5 flex items-baseline justify-between gap-4">
          {title && <h2 className={cn(label, "m-0 text-xs")}>[ {title} ]</h2>}
          {aside && <div className="text-[13px] text-muted-foreground">{aside}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

/** Kill conditions as the landing's vermilion exit-rules rows. `where` says who enforces each one. */
export function ExitRulesPanel({ conditions, where }: { conditions: KillCondition[]; where?: string[] }) {
  return (
    <section aria-label="Exit rules" className="bg-brand px-5 pb-1.5 pt-4 text-white">
      <p className="m-0 mb-1.5 flex justify-between gap-3 font-mono text-[11.5px] uppercase tracking-[0.08em] text-white/85">
        <span>[ Sells when ]</span>
        <span>any one is hit</span>
      </p>
      {conditions.length === 0 && <p className="m-0 border-t border-white/30 py-3 text-[15px]">No exit rules yet.</p>}
      {conditions.map((c, i) => {
        const r = ruleHeadline(c);
        return (
          <div key={i} className="grid grid-cols-[minmax(92px,auto)_minmax(0,1fr)] items-center gap-x-4 gap-y-0.5 border-t border-white/30 py-3">
            <span className="row-span-2 whitespace-nowrap font-heading text-[clamp(26px,2.4vw,34px)] font-semibold leading-none tracking-[-0.03em]">{r.big}</span>
            <span className="text-[15px]">{r.text}</span>
            <span className="font-mono text-[11px] tracking-[0.04em] text-white/80">{where?.[i] ?? (c.kind === "evidence" ? "checked by the agent" : "smart contract")}</span>
          </div>
        );
      })}
    </section>
  );
}

/** One row per position: weight, amount, why, and what it gains if you are right. */
export function BasketCard({ legs, amountUsd }: { legs: Leg[]; amountUsd?: number }) {
  const reduce = useReducedMotion() ?? false;
  return (
    <Panel title="Buys" aside={amountUsd !== undefined ? `${formatUsd(amountUsd)} · ${legs.length} position${legs.length === 1 ? "" : "s"}` : undefined}>
      {legs.length === 0 ? (
        <p className="m-0 text-muted-foreground">No positions.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0">
          {legs.map((l, i) => (
            <motion.li
              key={l.id}
              initial={reduce ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={reduce ? { duration: 0 } : { delay: i * 0.06, duration: 0.3, ease: EASE_OUT }}
              className="border-t border-line py-3.5 first:border-t-0 first:pt-0"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
                  <strong className="font-heading text-xl font-semibold tracking-[-0.02em]">{l.asset}</strong>
                  <span className={label}>
                    {l.action} · {l.venue.replace(/_/g, " ")}
                  </span>
                </div>
                <span className="font-mono text-sm tabular-nums text-ink">
                  {formatPct(l.weight, 0)}
                  {l.amountUsd !== undefined && <span className="text-muted-foreground"> · {formatUsd(l.amountUsd)}</span>}
                </span>
              </div>
              <div className="mt-2 h-1 bg-surface" aria-hidden>
                <motion.span
                  className="block h-full bg-brand"
                  initial={reduce ? false : { width: 0 }}
                  animate={{ width: `${Math.min(100, Math.max(0, l.weight * 100))}%` }}
                  transition={reduce ? { duration: 0 } : { ...SPRING_LAYOUT, delay: 0.1 + i * 0.06 }}
                />
              </div>
              <p className="m-0 mt-2 text-[14.5px] leading-6 text-ink-2">{l.reason}</p>
              <p className="m-0 mt-1.5 flex gap-2 text-[13px] leading-5 text-good">
                <span aria-hidden className="font-semibold">✓</span>
                <span>
                  <span className="sr-only">Gains if right: </span>
                  {l.gainsIfRight}
                </span>
              </p>
              {l.exitRoute && (
                <p className="m-0 mt-1.5 font-mono text-[11px] tracking-[0.03em] text-muted-foreground">
                  exit {l.exitRoute.assets.join(" → ")} · {l.exitRoute.venue.replace(/_/g, " ")} · max slip {(l.exitRoute.maxSlippageBps / 100).toFixed(2)}%
                </p>
              )}
            </motion.li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

/** Direction, horizon, confidence and exposures of the thesis. */
export function ThesisStrip({ take }: { take: TakeView }) {
  const t = take.thesis;
  if (!t) return null;
  const tone = t.direction === "long" ? "text-good border-good/40 bg-good-bg" : t.direction === "short" ? "text-bad border-bad/40 bg-bad-bg" : "text-info border-info/40 bg-info-bg";
  return (
    <Panel title="Thesis">
      <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-x-5 gap-y-3">
        <div>
          <dt className={label}>Direction</dt>
          <dd className="m-0 mt-1">
            <span className={cn("inline-flex h-6 items-center border px-2 font-mono text-[11px] font-medium uppercase tracking-[0.06em]", tone)}>{t.direction}</span>
          </dd>
        </div>
        <div>
          <dt className={label}>Horizon</dt>
          <dd className="m-0 mt-1 font-heading text-lg font-semibold">{t.horizonDays} days</dd>
        </div>
        <div>
          <dt className={label}>Model confidence</dt>
          <dd className="m-0 mt-1 font-heading text-lg font-semibold">{formatPct(t.confidence)}</dd>
        </div>
      </dl>
      <h3 className={cn(label, "m-0 mb-1.5 mt-4")}>Exposures</h3>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {t.exposures.map((e, i) => (
          <li key={i} className="flex flex-wrap items-baseline gap-x-2 text-[14.5px]">
            <span className={cn("font-mono font-semibold", e.sign > 0 ? "text-good" : "text-bad")}>{e.sign > 0 ? "+" : "−"}</span>
            <span className="text-ink">{e.factor}</span>
            {e.assets.length > 0 && <span className="font-mono text-xs text-muted-foreground">{e.assets.join(", ")}</span>}
          </li>
        ))}
      </ul>
      {t.events && t.events.length > 0 && (
        <>
          <h3 className={cn(label, "m-0 mb-1.5 mt-4")}>Events</h3>
          <ul className="m-0 list-none p-0 text-[14.5px]">
            {t.events.map((ev, i) => (
              <li key={i}>
                {ev.question} <span className="font-mono text-xs uppercase text-muted-foreground">({ev.side})</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Panel>
  );
}

export function ThesisSummary({ take }: { take: TakeView }) {
  const t = take.thesis;
  if (!t) return null;
  return t.assumptions.length === 0 ? (
    <p className="m-0 text-muted-foreground">None stated.</p>
  ) : (
    <ol className="m-0 list-none space-y-0 p-0">
      {t.assumptions.map((a, i) => (
        <li key={i} className="grid grid-cols-[1.75rem_minmax(0,1fr)] border-t border-line py-2 text-[14.5px] leading-6 first:border-t-0 first:pt-0">
          <span className="font-mono text-xs leading-6 text-muted-foreground">{String(i + 1).padStart(2, "0")}</span>
          <span>{a}</span>
        </li>
      ))}
    </ol>
  );
}

const SEVERITY_TONE: Record<SkepticObjection["severity"], string> = {
  high: "border-bad/40 bg-bad-bg text-bad",
  medium: "border-warn/40 bg-warn-bg text-warn",
  low: "border-line-2 bg-surface text-muted-foreground",
};

const KIND_LABEL: Record<SkepticObjection["kind"], string> = {
  missing_kill_condition: "missing exit",
  wrong_sign_leg: "wrong-sign leg",
  hidden_correlation: "correlation",
  sizing: "sizing",
  liquidity: "liquidity",
  other: "other",
};

export function objectionsOf(skeptic: SkepticView): { group: string; items: SkepticObjection[] }[] {
  return [
    { group: "Blocking", items: skeptic.blocking ?? [] },
    { group: "Needs your confirmation", items: skeptic.confirmation ?? [] },
    { group: "Notes", items: skeptic.notes ?? [] },
  ].filter((g) => g.items.length > 0);
}

/** The Skeptic's objections, grouped by what they mean for confirming. */
export function SkepticObjections({ skeptic, legs = [] }: { skeptic: SkepticView; legs?: Leg[] }) {
  const groups = objectionsOf(skeptic);
  if (groups.length === 0) return <p className="m-0 text-muted-foreground">No objections.</p>;
  return (
    <div className="space-y-3">
      {skeptic.unavailable && <p className="m-0 text-[13px] text-warn">The Skeptic could not be reached, so it asks you instead of clearing the plan.</p>}
      {groups.map((g) => (
        <div key={g.group}>
          <h3 className={cn(label, "m-0 mb-1.5")}>{g.group}</h3>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {g.items.map((o, i) => {
              const leg = o.legId ? legs.find((l) => l.id === o.legId) : undefined;
              return (
                <li key={i} className="text-[14px] leading-6">
                  <span className="mr-2 inline-flex flex-wrap gap-1 align-[1px]">
                    <span className={cn("inline-flex h-5 items-center border px-1.5 font-mono text-[10.5px] uppercase tracking-[0.06em]", SEVERITY_TONE[o.severity])}>{o.severity}</span>
                    <span className="inline-flex h-5 items-center border border-line px-1.5 font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
                      {KIND_LABEL[o.kind] ?? o.kind}
                      {leg ? ` · ${leg.asset}` : ""}
                    </span>
                  </span>
                  <span className="text-ink-2">{o.detail}</span>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** The plan a user confirms: thesis, what it buys and what the agent watches, next to when it sells and what the Skeptic said. */
export function ProposalReview({ take, footer }: { take: TakeView; footer?: ReactNode }) {
  const skeptic = take.skeptic;
  const hasObjections = skeptic ? objectionsOf(skeptic).length > 0 : false;
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(300px,1fr)]">
      <div className="flex min-w-0 flex-col gap-4">
        <ThesisStrip take={take} />
        <BasketCard legs={take.legs} amountUsd={take.amountUsd} />
        <Panel title="The agent keeps checking">
          <ThesisSummary take={take} />
        </Panel>
      </div>
      <div className="flex min-w-0 flex-col gap-4 lg:sticky lg:top-[84px]">
        <ExitRulesPanel conditions={take.killConditions.map((k) => k.condition)} where={take.killConditions.map((k) => (k.enforcement === "onchain" ? "smart contract" : "checked by the agent"))} />
        {skeptic && hasObjections && (
          <Panel title="Skeptic" aside={skeptic.revised ? "plan revised once" : undefined}>
            <SkepticObjections skeptic={skeptic} legs={take.legs} />
          </Panel>
        )}
        {footer}
      </div>
    </div>
  );
}
