"use client";
// Display blocks of a morph. Text arrives resolved from the API; tables and charts read the live data.
import { motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import type { ActivityBlock, AllocationBlock, HeaderBlock, LegColumn, LegsBlock, LiveData, LiveLeg, RulesBlock, SparklineBlock, StatsBlock, TextBlock, Tone } from "@/lib/morph";
import { ago, DASH, pct, shortAddress, toneOf, usd } from "./format";
import s from "./morph.module.css";

const badgeTone = (status: string): Tone => {
  const v = status.toLowerCase();
  if (v.includes("open")) return "good";
  if (v.includes("partial") || v.includes("awaiting") || v.includes("armed")) return "warn";
  if (v.includes("rejected") || v.includes("expired") || v.includes("cancel")) return "bad";
  if (v.includes("draft")) return "info";
  return "neutral";
};

export function Header({ block, live, compact }: { block: HeaderBlock; live: LiveData; compact?: boolean }) {
  return (
    <div className={s.header}>
      <div className={s.headerText}>
        <h3 className={s.title}>{block.title}</h3>
        {block.subtitle ? (
          <p className={s.subtitle}>
            {block.subtitle}
            {!compact && live.dryRun ? <span className={s.dryTag}>DRY RUN</span> : null}
          </p>
        ) : null}
      </div>
      {block.badge ? (
        <span className={s.badge} data-tone={badgeTone(live.displayStatus)}>
          {block.badge}
        </span>
      ) : null}
    </div>
  );
}

export function Stats({ block }: { block: StatsBlock }) {
  return (
    <div className={s.stats}>
      {block.items.map((item) => (
        <div key={item.label} className={s.stat} data-tone={item.tone ?? "neutral"}>
          <div className={s.statLabel}>{item.label}</div>
          <motion.div key={item.value} className={s.statValue} initial={{ opacity: 0.4, y: 3 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25 }} title={item.value}>
            {item.value}
          </motion.div>
          {item.hint ? <div className={s.statHint} title={item.hint}>{item.hint}</div> : null}
        </div>
      ))}
    </div>
  );
}

export function Allocation({ block, live }: { block: AllocationBlock; live: LiveData }) {
  const total = live.legs.reduce((sum, l) => sum + l.weight, 0) || 1;
  if (live.legs.length === 0) return null;
  return (
    <div className={s.section}>
      {block.title ? <h4 className={s.sectionTitle}>{block.title}</h4> : null}
      <div className={s.allocBar} role="img" aria-label={live.legs.map((l) => `${l.asset} ${Math.round((l.weight / total) * 100)}%`).join(", ")}>
        {live.legs.map((l, i) => (
          <motion.div
            key={l.id}
            className={`${s.allocSeg} ${s[`s${i % 8}`]}`}
            style={{ flexGrow: l.weight / total, flexBasis: 0, opacity: l.status === "exited" ? 0.35 : 1 }}
            initial={{ scaleX: 0 }}
            animate={{ scaleX: 1 }}
            transition={{ duration: 0.5, delay: i * 0.05, ease: "easeOut" }}
          />
        ))}
      </div>
      <div className={s.allocLegend}>
        {live.legs.map((l, i) => (
          <span key={l.id} className={s.allocKey}>
            <span className={`${s.swatch} ${s[`s${i % 8}`]}`} />
            {l.asset} {Math.round((l.weight / total) * 100)}%
          </span>
        ))}
      </div>
    </div>
  );
}

const COLUMN_LABEL: Record<LegColumn, string> = { venue: "Venue", weight: "Weight", price: "Price", change: "Since build", pnl: "PnL est.", status: "Status" };

/** Flashes a cell when its value changes between polls. */
function useFlash(value: unknown): boolean {
  const prev = useRef(value);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (prev.current !== value && prev.current !== undefined) {
      setOn(true);
      const t = setTimeout(() => setOn(false), 1200);
      prev.current = value;
      return () => clearTimeout(t);
    }
    prev.current = value;
  }, [value]);
  return on;
}

function LegCell({ leg, column }: { leg: LiveLeg; column: LegColumn }) {
  const flashing = useFlash(column === "price" ? leg.priceUsd : column === "pnl" ? leg.pnlUsd : undefined);
  const cls = flashing ? s.flash : "";
  switch (column) {
    case "venue":
      return <td className={s.muted}>{leg.venue.replace(/_/g, " ")}</td>;
    case "weight":
      return <td className={s.num}>{pct(leg.weight, false, 0)}</td>;
    case "price":
      return <td className={`${s.num} ${cls}`}>{usd(leg.priceUsd)}</td>;
    case "change":
      return <td className={`${s.num} ${s[toneOf(leg.changePct === undefined ? undefined : leg.changePct * leg.sign)] ?? ""}`}>{pct(leg.changePct, true, 2)}</td>;
    case "pnl":
      return <td className={`${s.num} ${cls} ${s[toneOf(leg.pnlUsd)] ?? ""}`}>{usd(leg.pnlUsd, true)}</td>;
    case "status":
      return <td className={s.muted}>{leg.status}</td>;
  }
}

export function Legs({ block, live, compact }: { block: LegsBlock; live: LiveData; compact?: boolean }) {
  if (live.legs.length === 0) return null;
  const columns = compact ? block.columns.filter((c) => c !== "venue" && c !== "status").slice(0, 3) : block.columns;
  return (
    <div className={s.section}>
      {block.title ? <h4 className={s.sectionTitle}>{block.title}</h4> : null}
      <div className={s.tableWrap}>
        <table className={s.table}>
          <thead>
            <tr>
              <th>Leg</th>
              {columns.map((c) => (
                <th key={c} className={c === "venue" || c === "status" ? undefined : s.num}>
                  {COLUMN_LABEL[c]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {live.legs.map((leg) => (
              <tr key={leg.id}>
                <td>
                  <span className={s.asset}>{leg.asset}</span>
                  <span className={s.legAction}>{leg.action}</span>
                  {block.showReasons && !compact ? <div className={s.reason}>{leg.gainsIfRight}</div> : null}
                </td>
                {columns.map((c) => (
                  <LegCell key={c} leg={leg} column={c} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function Rules({ block, live }: { block: RulesBlock; live: LiveData }) {
  return (
    <div className={s.section}>
      {block.title ? <h4 className={s.sectionTitle}>{block.title}</h4> : null}
      {live.rules.length === 0 ? (
        <p className={s.empty}>{live.missing.includes("rules") ? "Kill conditions unavailable right now." : "No kill conditions yet."}</p>
      ) : (
        <ul className={s.rules}>
          {live.rules.map((r) => (
            <motion.li key={r.id} className={s.rule} data-status={r.status} layout initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
              <span className={s.ruleText}>{r.text}</span>
              <span className={s.chip} data-kind={r.enforcement}>
                {r.enforcement === "onchain" ? "on-chain" : "watcher"}
              </span>
              {r.status !== "active" ? (
                <span className={s.chip} data-kind={r.status}>
                  {r.status}
                </span>
              ) : null}
            </motion.li>
          ))}
        </ul>
      )}
      {block.showModule ? (
        <div className={s.moduleRow}>
          <span>
            Rule module: {live.moduleAddress ? <span className={s.mono} title={live.moduleAddress}>{shortAddress(live.moduleAddress)}</span> : <span className={s.muted}>not deployed{live.onchainRules === 0 ? " (watcher enforces)" : ""}</span>}
          </span>
          <span>
            Next check: <strong>{live.nextCheckAt ? ago(live.nextCheckAt, Date.parse(live.asOf)) : DASH}</strong>
          </span>
          <span>Every {Math.round(live.checkIntervalSec / 60) >= 60 ? `${+(live.checkIntervalSec / 3600).toFixed(1)} h` : `${Math.round(live.checkIntervalSec / 60)} min`}</span>
        </div>
      ) : null}
    </div>
  );
}

export function Sparkline({ block, live, compact }: { block: SparklineBlock; live: LiveData; compact?: boolean }) {
  const points = live.convictionHistory.length ? live.convictionHistory.map((h) => h.value) : live.conviction !== undefined ? [live.conviction] : [];
  if (points.length === 0) {
    return compact ? null : (
      <div className={s.section}>
        {block.title ? <h4 className={s.sectionTitle}>{block.title}</h4> : null}
        <p className={s.empty}>No evidence scored yet.</p>
      </div>
    );
  }
  const series = points.length === 1 ? [points[0]!, points[0]!] : points;
  const W = 100;
  const H = 40;
  const x = (i: number) => (i / (series.length - 1)) * W;
  const y = (v: number) => H - Math.max(0, Math.min(1, v)) * H;
  const line = series.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(2)},${y(v).toFixed(2)}`).join(" ");
  const area = `${line} L${W},${H} L0,${H} Z`;
  return (
    <div className={s.section}>
      {block.title ? <h4 className={s.sectionTitle}>{block.title}</h4> : null}
      <svg className={s.spark} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Conviction ${pct(live.conviction, false, 0)}`}>
        <path className={s.sparkArea} d={area} />
        {block.showThresholds && live.tauTrim !== undefined ? <line className={s.sparkTrim} x1={0} x2={W} y1={y(live.tauTrim)} y2={y(live.tauTrim)} /> : null}
        {block.showThresholds && live.tauExit !== undefined ? <line className={s.sparkExit} x1={0} x2={W} y1={y(live.tauExit)} y2={y(live.tauExit)} /> : null}
        <motion.path className={s.sparkLine} d={line} initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.8, ease: "easeOut" }} />
      </svg>
      {block.showThresholds && !compact ? (
        <div className={s.sparkLegend}>
          <span>now {pct(live.conviction, false, 0)}</span>
          {live.tauTrim !== undefined ? <span>trim below {pct(live.tauTrim, false, 0)}</span> : null}
          {live.tauExit !== undefined ? <span>exit below {pct(live.tauExit, false, 0)}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

export function Activity({ block, live }: { block: ActivityBlock; live: LiveData }) {
  const steps = live.steps.slice(0, block.limit);
  return (
    <div className={s.section}>
      {block.title ? <h4 className={s.sectionTitle}>{block.title}</h4> : null}
      {steps.length === 0 ? (
        <p className={s.empty}>No recent agent steps.</p>
      ) : (
        <ul className={s.steps}>
          {steps.map((step) => (
            <motion.li key={step.id} className={s.step} layout initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }}>
              <span className={s.dot} data-status={step.status} />
              <span>
                <span className={s.stepTitle}>{step.title}</span>
                {step.summary ? <div className={s.stepSummary}>{step.summary}</div> : null}
              </span>
              <span className={s.stepTime}>{ago(step.ts, Date.parse(live.asOf))}</span>
            </motion.li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function Text({ block }: { block: TextBlock }) {
  return (
    <p className={s.text} data-tone={block.tone ?? "neutral"}>
      {block.text}
    </p>
  );
}
