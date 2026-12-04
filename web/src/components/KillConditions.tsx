import type { KillCondition, KillConditionRecord } from "@/lib/api";
import { describeCondition, formatTime } from "@/lib/format";
import { Badge } from "./ui";

/** Proposal view: conditions without runtime state. */
export function KillConditionPreview({ conditions }: { conditions: KillCondition[] }) {
  return (
    <ul className="plain-list">
      {conditions.map((c, i) => (
        <li key={i} className="row">
          <span className="kill-dot" aria-hidden />
          <span>{describeCondition(c)}</span>
          <Badge tone={c.kind === "evidence" ? "neutral" : "info"}>{c.kind === "evidence" ? "off-chain" : c.kind}</Badge>
        </li>
      ))}
    </ul>
  );
}

const STATUS_TONE = { active: "good", triggered: "bad", cleared: "neutral" } as const;

/** Detail view: enforcement (on-chain rule module or off-chain watcher) and live status. */
export function KillConditionList({ items }: { items: KillConditionRecord[] }) {
  if (items.length === 0) return <p className="muted">No kill conditions recorded.</p>;
  return (
    <ul className="plain-list">
      {items.map((k) => (
        <li key={k.id} className={`kill ${k.status}`}>
          <div className="row">
            <span className="kill-dot" aria-hidden />
            <strong>{describeCondition(k.condition)}</strong>
          </div>
          <div className="row wrap">
            <Badge tone={STATUS_TONE[k.status]}>{k.status}</Badge>
            <Badge tone={k.enforcement === "onchain" ? "info" : "neutral"} title={k.enforcement === "onchain" ? "Enforced by a rule module on Hedera" : "Checked by the off-chain watcher"}>
              {k.enforcement === "onchain" ? "on-chain" : "off-chain"}
            </Badge>
            {k.moduleAddress && <code className="mono">{k.moduleAddress}</code>}
            {k.triggeredAt && <span className="muted">triggered {formatTime(k.triggeredAt)}</span>}
          </div>
        </li>
      ))}
    </ul>
  );
}
