"use client";

import Link from "next/link";
import { useState } from "react";
import { api } from "@/lib/api";
import { formatTime, formatUsd } from "@/lib/format";
import { useTakeLive } from "@/lib/useTakeLive";
import { ConvictionGauge } from "./ConvictionGauge";
import { EvidenceGraph } from "./EvidenceGraph";
import { KillConditionList } from "./KillConditions";
import { ThesisSummary } from "./ProposalReview";
import { Executions, HcsTimeline, PnlLine } from "./TakeSections";
import { Badge, Card, ErrorBanner, Notice, Spinner, StatusBadge } from "./ui";

const CONNECTION = {
  connecting: { tone: "neutral", text: "connecting" },
  live: { tone: "good", text: "live" },
  reconnecting: { tone: "warn", text: "reconnecting" },
  closed: { tone: "bad", text: "disconnected" },
} as const;

export function TakeDetail({ id }: { id: string }) {
  const { take, graph, thresholds, hcs, connection, error, reload } = useTakeLive(id);
  const [busy, setBusy] = useState<"exit" | "approve" | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);

  async function act(kind: "exit" | "approve") {
    if (kind === "exit" && !window.confirm("Exit this take? The agent unwinds the position through its committed exit routes.")) return;
    setBusy(kind);
    setActionError(null);
    try {
      if (kind === "exit") await api.exit(id, "owner requested exit");
      else await api.approve(id);
      await reload();
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(null);
    }
  }

  if (error && !take) {
    return (
      <div className="stack">
        <ErrorBanner error={error} />
        <Link href="/takes">← All takes</Link>
      </div>
    );
  }
  if (!take) return <Spinner label="Loading take…" />;

  const canExit = take.status === "open" || take.status === "partial" || take.status === "armed";
  const awaiting = take.displayStatus === "awaiting_approval";
  const conn = CONNECTION[connection];

  return (
    <div className="stack wide">
      <div className="row between wrap">
        <Link href="/takes" className="muted">
          ← All takes
        </Link>
        <div className="row wrap">
          <Badge tone={conn.tone} title="Evidence graph stream">
            ● {conn.text}
          </Badge>
          <Badge tone="info">{take.network}</Badge>
        </div>
      </div>

      <header className="detail-head">
        <div>
          <h1>“{take.text}”</h1>
          <div className="row wrap muted">
            <StatusBadge status={take.displayStatus} />
            <span>{formatUsd(take.amountUsd)}</span>
            <PnlLine take={take} />
            <span>opened {formatTime(take.createdAt)}</span>
            {take.closedAt && <span>closed {formatTime(take.closedAt)}</span>}
          </div>
        </div>
        <div className="row">
          {awaiting && (
            <button className="btn primary" disabled={busy !== null} onClick={() => void act("approve")}>
              {busy === "approve" ? "Approving…" : "Approve as owner"}
            </button>
          )}
          {canExit && (
            <button className="btn danger" disabled={busy !== null} onClick={() => void act("exit")}>
              {busy === "exit" ? "Exiting…" : take.status === "armed" ? "Cancel take" : "Exit take"}
            </button>
          )}
        </div>
      </header>

      <ErrorBanner error={actionError} />
      {awaiting && <Notice tone="warn">This take is above your autonomy threshold and waits for owner approval before it executes.</Notice>}
      {take.status === "armed" && take.condition && (
        <Notice>
          Armed: opens when {take.condition.pair} {take.condition.op} {take.condition.level}.
        </Notice>
      )}
      {take.rejectedReason && <Notice tone="warn">Rejected: {take.rejectedReason}</Notice>}

      <div className="split">
        <Card title="Evidence graph" aside={<span className="muted small">click a node to trace its evidence</span>} className="graph-card">
          <EvidenceGraph graph={graph} />
        </Card>
        <div className="stack">
          <Card title="Conviction">
            <ConvictionGauge value={graph.conviction} tauTrim={thresholds.tauTrim} tauExit={thresholds.tauExit} history={graph.history} />
          </Card>
          <Card title="Kill conditions">
            <KillConditionList items={take.killConditions} />
          </Card>
        </div>
      </div>

      <div className="two-col">
        <Card title="Thesis">{take.thesis ? <ThesisSummary take={take} /> : <p className="muted">No thesis yet.</p>}</Card>
        <Card title="Basket">
          {take.legs.length === 0 ? (
            <p className="muted">No legs.</p>
          ) : (
            <ul className="plain-list">
              {take.legs.map((l) => (
                <li key={l.id} className="leg compact">
                  <div className="row between wrap">
                    <div className="row">
                      <strong>{l.asset}</strong>
                      <Badge>{l.venue}</Badge>
                      <Badge tone={l.status === "open" ? "good" : l.status === "failed" ? "bad" : "neutral"}>{l.status}</Badge>
                    </div>
                    <span>
                      {(l.weight * 100).toFixed(0)}%{l.amountUsd !== undefined ? ` · ${formatUsd(l.amountUsd)}` : ""}
                    </span>
                  </div>
                  <p className="small">{l.reason}</p>
                  <p className="small gains-line">✓ {l.gainsIfRight}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card title="Executions">
        <Executions items={take.executions} network={take.network} />
      </Card>
      <Card title="HCS audit timeline" aside={take.thesisHash ? <span className="muted small">thesis hash {take.thesisHash.slice(0, 19)}…</span> : undefined}>
        <HcsTimeline data={hcs} />
      </Card>
    </div>
  );
}
