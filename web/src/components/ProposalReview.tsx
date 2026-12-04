"use client";

import { formatPct, formatUsd } from "@/lib/format";
import type { Leg, TakeView } from "@/lib/api";
import { KillConditionPreview } from "./KillConditions";
import { Badge, Card } from "./ui";

const DIRECTION_TONE = { long: "good", short: "bad", relative: "info" } as const;

function LegCard({ leg }: { leg: Leg }) {
  return (
    <article className="leg">
      <header className="row between">
        <div className="row">
          <strong className="leg-asset">{leg.asset}</strong>
          <Badge>{leg.venue}</Badge>
          <Badge>{leg.action}</Badge>
        </div>
        <div className="leg-size">
          <strong>{formatPct(leg.weight, 0)}</strong>
          {leg.amountUsd !== undefined && <span className="muted"> · {formatUsd(leg.amountUsd)}</span>}
        </div>
      </header>
      <div className="weight-bar" aria-hidden>
        <span style={{ width: `${Math.min(100, Math.max(0, leg.weight * 100))}%` }} />
      </div>
      <p>
        <span className="label">Why</span> {leg.reason}
      </p>
      <p className="gains">
        <span className="check" aria-hidden>
          ✓
        </span>
        <span>
          <span className="label">Gains if right</span> {leg.gainsIfRight}
        </span>
      </p>
      {leg.exitRoute && (
        <p className="muted small">
          Exit route: {leg.exitRoute.assets.join(" → ")} via {leg.exitRoute.venue} (max slippage {(leg.exitRoute.maxSlippageBps / 100).toFixed(2)}%)
        </p>
      )}
    </article>
  );
}

export function ThesisSummary({ take }: { take: TakeView }) {
  const t = take.thesis;
  if (!t) return null;
  return (
    <div className="thesis">
      <div className="row wrap">
        <Badge tone={DIRECTION_TONE[t.direction]}>{t.direction}</Badge>
        <span>
          Horizon <strong>{t.horizonDays} days</strong>
        </span>
        <span title="Model-stated, informational only">
          Stated confidence <strong>{formatPct(t.confidence)}</strong>
        </span>
      </div>
      <h3>Exposures</h3>
      <ul className="plain-list">
        {t.exposures.map((e, i) => (
          <li key={i} className="row wrap">
            <Badge tone={e.sign > 0 ? "good" : "bad"}>{e.sign > 0 ? "long" : "short"}</Badge>
            <span>{e.factor}</span>
            <span className="muted">via</span>
            {e.assets.map((a) => (
              <code key={a} className="chip">
                {a}
              </code>
            ))}
          </li>
        ))}
      </ul>
      {t.events && t.events.length > 0 && (
        <>
          <h3>Event exposures</h3>
          <ul className="plain-list">
            {t.events.map((e, i) => (
              <li key={i}>
                <Badge>{e.side}</Badge> {e.question}
              </li>
            ))}
          </ul>
        </>
      )}
      <h3>Assumptions</h3>
      {t.assumptions.length === 0 ? (
        <p className="muted">None stated.</p>
      ) : (
        <ul className="bullets">
          {t.assumptions.map((a, i) => (
            <li key={i}>{a}</li>
          ))}
        </ul>
      )}
      <p className="hint">Each assumption becomes a hypothesis in the evidence graph; evidence that disproves one turns it red.</p>
    </div>
  );
}

/** The proposal a user confirms: thesis, kill conditions and basket legs with their sign check. */
export function ProposalReview({ take, footer }: { take: TakeView; footer?: React.ReactNode }) {
  return (
    <div className="stack">
      <Card title="Thesis" aside={<span className="muted">{formatUsd(take.amountUsd)} on {take.network}</span>}>
        <p className="quote">“{take.text}”</p>
        <ThesisSummary take={take} />
      </Card>
      <Card title="Kill conditions" aside={<span className="muted">any one of these closes the take</span>}>
        <KillConditionPreview conditions={take.killConditions.map((k) => k.condition)} />
        {take.condition && (
          <p className="hint">
            Entry condition: this take stays armed until {take.condition.pair} {take.condition.op} {take.condition.level}
            {take.condition.expiresAt ? ` (expires ${new Date(take.condition.expiresAt).toLocaleString()})` : ""}.
          </p>
        )}
      </Card>
      <Card title="Basket" aside={<span className="muted">{take.legs.length} leg{take.legs.length === 1 ? "" : "s"}</span>}>
        <div className="legs">
          {take.legs.map((l) => (
            <LegCard key={l.id} leg={l} />
          ))}
        </div>
      </Card>
      {footer}
    </div>
  );
}
