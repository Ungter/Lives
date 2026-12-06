"use client";

import type { KillCondition, Leg, TakeView } from "@/lib/api";
import { formatPct, formatUsd } from "@/lib/format";
import s from "./composer.module.css";
import { Card } from "./ui";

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

/** Kill conditions as the landing's vermilion exit-rules rows. `where` says who enforces each one. */
export function ExitRulesPanel({ conditions, where }: { conditions: KillCondition[]; where?: string[] }) {
  return (
    <section className={s.rules} aria-label="Exit rules">
      <p className={s.rulesLabel}>
        <span>[ Sells when ]</span>
        <span>any one is hit</span>
      </p>
      {conditions.map((c, i) => {
        const r = ruleHeadline(c);
        return (
          <div key={i} className={s.rule}>
            <span className={s.ruleBig}>{r.big}</span>
            <span className={s.ruleText}>{r.text}</span>
            <span className={s.ruleWhere}>{where?.[i] ?? (c.kind === "evidence" ? "checked by the agent" : "smart contract")}</span>
          </div>
        );
      })}
    </section>
  );
}

/** One row per position: weight, amount, why. The check mark carries the sign check ("gains if right"). */
export function BasketCard({ legs }: { legs: Leg[] }) {
  return (
    <Card title="Buys">
      <ul className={s.legs}>
        {legs.map((l) => (
          <li key={l.id} className={s.leg}>
            <div className={s.legName}>
              <strong>{l.asset}</strong>
              <span className={s.check} title={l.gainsIfRight} aria-label={l.gainsIfRight}>
                ✓
              </span>
              <span>{l.venue.replace(/_/g, " ")}</span>
            </div>
            <div className={s.legSize}>
              {formatPct(l.weight, 0)}
              {l.amountUsd !== undefined && <span> · {formatUsd(l.amountUsd)}</span>}
            </div>
            <div className={s.bar} aria-hidden>
              <span style={{ width: `${Math.min(100, Math.max(0, l.weight * 100))}%` }} />
            </div>
            <p className={s.why}>{l.reason}</p>
            {l.exitRoute && (
              <p className={s.route}>
                {l.action} · exit {l.exitRoute.assets.join(" → ")} · max slip {(l.exitRoute.maxSlippageBps / 100).toFixed(2)}%
              </p>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function ThesisSummary({ take }: { take: TakeView }) {
  const t = take.thesis;
  if (!t) return null;
  return t.assumptions.length === 0 ? (
    <p className="muted">None stated.</p>
  ) : (
    <ol className={s.assumptions}>
      {t.assumptions.map((a, i) => (
        <li key={i}>{a}</li>
      ))}
    </ol>
  );
}

/** The plan a user confirms: what it buys and what the agent watches, next to when it sells. */
export function ProposalReview({ take, footer }: { take: TakeView; footer?: React.ReactNode }) {
  return (
    <div className={s.reviewGrid}>
      <div className={s.col}>
        <BasketCard legs={take.legs} />
        <Card title="The agent keeps checking">
          <ThesisSummary take={take} />
        </Card>
      </div>
      <div className={s.col}>
        <ExitRulesPanel conditions={take.killConditions.map((k) => k.condition)} where={take.killConditions.map((k) => (k.enforcement === "onchain" ? "smart contract" : "checked by the agent"))} />
        {footer}
      </div>
    </div>
  );
}
