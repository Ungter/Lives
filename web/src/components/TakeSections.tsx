import type { ExecutionView, HcsResponse, TakeView } from "@/lib/api";
import { formatTime, formatUsd, shortHash } from "@/lib/format";
import { Badge } from "./ui";

const EXEC_TONE: Record<string, "good" | "bad" | "warn" | "neutral" | "info"> = {
  settled: "good",
  failed: "bad",
  compensated: "warn",
  submitted: "info",
  simulated: "info",
};

export function Executions({ items, network }: { items: ExecutionView[]; network: string }) {
  if (items.length === 0) return <p className="muted">No executions yet.</p>;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Step</th>
            <th>Kind</th>
            <th>Status</th>
            <th>Transaction</th>
            <th>Time</th>
          </tr>
        </thead>
        <tbody>
          {items.map((e, i) => (
            <tr key={`${e.stepId}-${i}`}>
              <td>
                <code>{e.stepId}</code>
              </td>
              <td>{e.kind}</td>
              <td>
                <div className="row wrap">
                  <Badge tone={EXEC_TONE[e.status] ?? "neutral"}>{e.status}</Badge>
                  {e.dryRun && <Badge tone="warn" title="Simulated only; nothing was sent">dry-run</Badge>}
                </div>
                {e.error && <div className="small bad-text">{e.error}</div>}
              </td>
              <td>
                {e.txId && e.hashscanUrl ? (
                  <a href={e.hashscanUrl} target="_blank" rel="noreferrer" title={`View on HashScan (${network})`}>
                    <code>{shortHash(e.txId, 16, 8)}</code> ↗
                  </a>
                ) : e.txId ? (
                  <code title="Not on chain">{shortHash(e.txId, 16, 8)}</code>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td className="muted">{formatTime(e.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TYPE_TONE: Record<string, "good" | "bad" | "warn" | "neutral" | "info"> = {
  TAKE_OPENED: "good",
  THESIS: "info",
  PLAN: "info",
  LEG_EXECUTED: "good",
  EVIDENCE: "neutral",
  CONVICTION: "neutral",
  TRIM: "warn",
  EXIT: "bad",
  POSTMORTEM: "neutral",
};

function bodySummary(body: Record<string, unknown> | undefined): string {
  if (!body) return "";
  const parts = Object.entries(body)
    .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
    .slice(0, 4)
    .map(([k, v]) => `${k}: ${String(v)}`);
  return parts.join(" · ");
}

export function HcsTimeline({ data }: { data: HcsResponse | null }) {
  if (!data) return <p className="muted">Loading timeline…</p>;
  return (
    <div className="stack">
      <div className="row wrap muted small">
        {data.topicId ? (
          <>
            <span>
              Topic <code>{data.topicId}</code>
            </span>
            {data.topicUrl && (
              <a href={data.topicUrl} target="_blank" rel="noreferrer">
                View on HashScan ↗
              </a>
            )}
          </>
        ) : (
          <span>No HCS topic yet: it is created when the take is confirmed.</span>
        )}
      </div>
      {data.mirrorError && <div className="banner banner-warn">Mirror node unavailable ({data.mirrorError}); showing locally recorded messages only.</div>}
      {data.entries.length === 0 ? (
        <p className="muted">No messages yet.</p>
      ) : (
        <ol className="timeline">
          {data.entries.map((e) => (
            <li key={`${e.source}-${e.seq}`} className={e.dryRun ? "dry" : undefined}>
              <div className="row wrap">
                <Badge tone={TYPE_TONE[e.type] ?? "neutral"}>{e.type}</Badge>
                <span className="muted small">#{e.seq}</span>
                {e.dryRun && <Badge tone="warn" title="Recorded locally in dry-run; not published to the network">dry-run</Badge>}
                {!e.valid && <Badge tone="bad">invalid envelope</Badge>}
                <span className="muted small">{formatTime(e.timestamp)}</span>
              </div>
              {bodySummary(e.body) && <div className="small">{bodySummary(e.body)}</div>}
              {e.hashes && Object.keys(e.hashes).length > 0 && (
                <div className="small muted">
                  {Object.entries(e.hashes).map(([name, h]) => (
                    <span key={name} className="hash" title={h}>
                      {name} <code>{shortHash(h.replace("sha256:", ""), 10, 6)}</code>
                    </span>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function PnlLine({ take }: { take: TakeView }) {
  if (take.pnlUsd === undefined) return <span className="muted">P&amp;L —</span>;
  const tone = take.pnlUsd > 0 ? "good-text" : take.pnlUsd < 0 ? "bad-text" : "";
  return (
    <span>
      P&amp;L <strong className={tone}>{formatUsd(take.pnlUsd)}</strong>
    </span>
  );
}
