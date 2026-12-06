"use client";

import Link from "next/link";
import { useState } from "react";
import { MorphView } from "@/components/morph/MorphView";
import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { api, type GraphNode, type HcsResponse, type TakeView } from "@/lib/api";
import { formatPct, formatShortTime, formatTime, formatUsd, shortHash, shortId } from "@/lib/format";
import type { GraphState } from "@/lib/graphState";
import { useTakeLive, type Connection } from "@/lib/useTakeLive";
import { AgentFeed } from "./AgentFeed";
import { EvidenceGraph } from "./EvidenceGraph";
import { ruleHeadline } from "./ProposalReview";
import { StatusPill } from "./StatusPill";
import s from "./take.module.css";
import { Badge, Card, ErrorBanner, Notice, Spinner } from "./ui";

const CONNECTION: Record<Connection, string> = {
  connecting: "connecting",
  live: "live",
  reconnecting: "reconnecting",
  closed: "disconnected",
  demo: "sample data",
};

const DAY = 86_400_000;

export function TakeDetail({ id }: { id: string }) {
  const { take, graph, thresholds, hcs, steps, stepsLoaded, connection, error, reload } = useTakeLive(id);
  const [busy, setBusy] = useState<"exit" | "approve" | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  // read the clock once per visit; days-left does not need to tick
  const [now] = useState(() => Date.now());

  async function act(kind: "exit" | "approve") {
    if (kind === "exit" && !window.confirm("Sell everything in this hunch now? The agent unwinds each position through its exit route.")) return;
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
      <div className={s.page}>
        <ErrorBanner error={error} />
        <Link href="/takes">← Hunches</Link>
      </div>
    );
  }
  if (!take) return <Spinner label="Loading hunch…" />;

  const canExit = take.status === "open" || take.status === "partial" || take.status === "armed";
  const awaiting = take.displayStatus === "awaiting_approval";
  const time = take.killConditions.find((k) => k.condition.kind === "timeAfter")?.condition;
  const endMs = time?.kind === "timeAfter" ? time.unix * 1000 : take.thesis ? Date.parse(take.createdAt) + take.thesis.horizonDays * DAY : undefined;
  const daysLeft = endMs !== undefined ? Math.max(0, Math.ceil((endMs - now) / DAY)) : undefined;
  const pnlPct = take.pnlUsd !== undefined && take.amountUsd > 0 ? take.pnlUsd / take.amountUsd : undefined;
  const conv = graph.conviction;
  const convState = conv < thresholds.tauExit ? "sell" : conv < thresholds.tauTrim ? "trim" : "hold";

  return (
    <div className={s.page}>
      <div className={s.topbar}>
        <Link href="/takes" className={s.back}>
          ← Hunches
        </Link>
        <div className="row wrap">
          <span className={s.live} data-state={connection} title="Evidence stream">
            <i aria-hidden />
            {CONNECTION[connection]}
          </span>
          <Badge tone="info">{take.network}</Badge>
        </div>
      </div>

      <div className={s.head}>
        <div>
          <StatusPill status={take.displayStatus} />
          <h1 className={s.title}>{take.text}</h1>
          <p className={s.meta}>
            #{shortId(take.id)} · opened {formatTime(take.createdAt)}
            {take.closedAt ? ` · closed ${formatTime(take.closedAt)}` : ""}
            {take.riskDialOverride !== undefined ? ` · dial ${take.riskDialOverride}` : ""}
          </p>
        </div>
        <div className={s.actions}>
          {awaiting && (
            <button className="btn primary" disabled={busy !== null} onClick={() => void act("approve")}>
              {busy === "approve" ? "Approving…" : "Approve"}
            </button>
          )}
          {canExit && (
            <button className="btn danger" disabled={busy !== null} onClick={() => void act("exit")}>
              {busy === "exit" ? "Selling…" : take.status === "armed" ? "Cancel" : "Sell now"}
            </button>
          )}
        </div>
      </div>

      <ErrorBanner error={actionError} />
      {awaiting && <Notice tone="warn">Above your approval limit. Nothing is bought until you approve.</Notice>}
      {take.status === "armed" && take.condition && (
        <Notice>
          Waiting: buys when {take.condition.pair} {take.condition.op === "<" ? "falls below" : "rises above"} {take.condition.level}.
        </Notice>
      )}
      {take.rejectedReason && <Notice tone="warn">Rejected: {take.rejectedReason}</Notice>}

      <div className={s.stats}>
        <div className={s.stat}>
          <span>Invested</span>
          <b>{formatUsd(take.amountUsd)}</b>
          <small>{take.legs.length} positions</small>
        </div>
        <div className={s.stat}>
          <span>P&amp;L</span>
          <b className={take.pnlUsd === undefined ? undefined : take.pnlUsd >= 0 ? s.up : s.down}>{take.pnlUsd === undefined ? "—" : `${take.pnlUsd >= 0 ? "+" : ""}${formatUsd(take.pnlUsd)}`}</b>
          <small>{pnlPct === undefined ? "not priced yet" : `${pnlPct >= 0 ? "+" : ""}${formatPct(pnlPct, 1)}`}</small>
        </div>
        <div className={s.stat}>
          <span>Conviction</span>
          <b>{formatPct(conv)}</b>
          <small>{convState === "hold" ? "holding" : convState === "trim" ? `below ${formatPct(thresholds.tauTrim)}: trims` : `below ${formatPct(thresholds.tauExit)}: sells`}</small>
        </div>
        <div className={s.stat}>
          <span>Time left</span>
          <b>{take.closedAt ? "—" : daysLeft !== undefined ? `${daysLeft}d` : "—"}</b>
          <small>{endMs ? `ends ${new Date(endMs).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}` : "no end date"}</small>
        </div>
      </div>

      {/* the take's morph: its live panel, built by the agent (renders nothing until it exists) */}
      <div className="empty:hidden">
        <MorphView takeId={take.id} variant="full" />
      </div>

      <div className={s.grid}>
        <div className={s.col}>
          <Card title="Conviction">
            <Conviction graph={graph} tauTrim={thresholds.tauTrim} tauExit={thresholds.tauExit} />
          </Card>
          <Card
            title="Agent activity"
            aside={
              <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
                {steps.filter((x) => x.kind !== "phase").length} steps · {new Set(steps.map((x) => x.runId)).size} runs
              </span>
            }
          >
            {stepsLoaded || steps.length ? (
              <AgentFeed steps={steps} live={steps.some((x) => x.status === "running")} emptyText="The agent has not run on this hunch yet." />
            ) : (
              <Spinner label="Loading activity…" />
            )}
          </Card>
          <Evidence graph={graph} />
        </div>

        <div className={s.col}>
          <Rules take={take} />
          <Positions take={take} />
          {take.thesis && (
            <Card title="Thesis">
              <dl className="grid-2" style={{ margin: 0 }}>
                <KV k="Direction" v={take.thesis.direction} />
                <KV k="Horizon" v={`${take.thesis.horizonDays} days`} />
                <KV k="Model confidence" v={formatPct(take.thesis.confidence)} />
                <KV k="Exposure" v={take.thesis.exposures.map((e) => `${e.sign > 0 ? "+" : "−"} ${e.factor}`).join(", ")} />
              </dl>
            </Card>
          )}
        </div>
      </div>

      <Activity take={take} hcs={hcs} />
    </div>
  );
}

function KV({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <dt className="label">{k}</dt>
      <dd style={{ margin: "4px 0 0" }}>{v}</dd>
    </div>
  );
}

function Conviction({ graph, tauTrim, tauExit }: { graph: GraphState; tauTrim: number; tauExit: number }) {
  const v = Math.min(1, Math.max(0, graph.conviction));
  const values = [0.5, ...graph.history.map((h) => h.value)];
  const W = 100;
  const H = 40;
  const x = (i: number) => (i / Math.max(1, values.length - 1)) * W;
  const y = (n: number) => H - n * H;
  const line = values.map((n, i) => `${i ? "L" : "M"}${x(i).toFixed(2)} ${y(n).toFixed(2)}`).join(" ");
  return (
    <div>
      <div className={s.convHead}>
        <span className={s.convValue}>{formatPct(v)}</span>
        <span className={s.convState}>started at 50% · {graph.history.length} update{graph.history.length === 1 ? "" : "s"}</span>
      </div>
      <div className={s.meter} role="img" aria-label={`Conviction ${formatPct(v)}; trims below ${formatPct(tauTrim)}, sells below ${formatPct(tauExit)}`}>
        <span className={s.meterFill} style={{ width: `${v * 100}%` }} />
        <span className={s.meterMark} style={{ left: `${tauTrim * 100}%` }} data-label={`trim ${formatPct(tauTrim)}`} />
        <span className={s.meterMark} style={{ left: `${tauExit * 100}%`, background: "var(--brand)" }} data-label={`sell ${formatPct(tauExit)}`} />
      </div>
      {values.length > 1 && (
        <>
          <svg className={s.chart} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Conviction history">
            <path className={s.chartArea} d={`${line} L${W} ${H} L0 ${H} Z`} />
            <line className={s.chartRule} x1={0} x2={W} y1={y(tauTrim)} y2={y(tauTrim)} stroke="var(--ink)" />
            <line className={s.chartRule} x1={0} x2={W} y1={y(tauExit)} y2={y(tauExit)} stroke="var(--brand)" />
            <path className={s.chartLine} d={line} />
          </svg>
          <div className={s.chartAxis}>
            <span>start</span>
            <span>now</span>
          </div>
        </>
      )}
    </div>
  );
}

function Evidence({ graph }: { graph: GraphState }) {
  const [tab, setTab] = useState<"findings" | "graph">("findings");
  const nodes = Object.values(graph.nodes);
  const findings = nodes.filter((n) => n.type === "finding").sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  const hyps = nodes.filter((n) => n.type === "hypothesis");
  return (
    <Card title="Evidence" aside={<span className="muted small">{findings.length} findings</span>}>
      <Tabs value={tab} onValueChange={(v) => setTab(v as "findings" | "graph")} variant="underline" className="mb-3">
        <TabsList aria-label="Evidence view" className="border-b border-line">
          <TabsTrigger value="findings" indicatorClassName="bg-brand" className="font-mono text-[12px] uppercase tracking-[0.06em]">
            Findings
          </TabsTrigger>
          <TabsTrigger value="graph" indicatorClassName="bg-brand" className="font-mono text-[12px] uppercase tracking-[0.06em]">
            Graph
          </TabsTrigger>
        </TabsList>
      </Tabs>
      {tab === "graph" ? (
        <EvidenceGraph graph={graph} />
      ) : (
        <>
          {findings.length === 0 ? <p className="muted">No findings yet. The agent checks prices and news on a schedule.</p> : <Findings items={findings} />}
          {hyps.length > 0 && (
            <>
              <h3>What it is testing</h3>
              <ul className={s.hyps}>
                {hyps.map((h) => (
                  <li key={h.id}>
                    <span>{h.content}</span>
                    <Badge tone={h.status === "supported" ? "good" : h.status === "disproved" ? "bad" : "neutral"}>{h.status === "active" ? "open" : h.status}</Badge>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </Card>
  );
}

function Findings({ items }: { items: GraphNode[] }) {
  return (
    <ul className={s.findings}>
      {items.map((f) => {
        const pts = Math.round((f.meta.polarity ?? 0) * (f.meta.strength ?? 0) * 100);
        return (
          <li key={f.id} className={s.finding}>
            <p>{f.content}</p>
            <span className={`${s.delta} ${pts > 0 ? s.up : pts < 0 ? s.down : ""}`}>{pts === 0 ? "0" : `${pts > 0 ? "+" : "−"}${Math.abs(pts)} pts`}</span>
            <small>
              {f.source?.label ?? f.source?.type ?? "agent"}
              {f.meta.costUsd ? ` · paid ${formatUsd(f.meta.costUsd)}` : ""}
              {f.createdAt ? ` · ${formatTime(f.createdAt)}` : ""}
            </small>
          </li>
        );
      })}
    </ul>
  );
}

const RULE_STATE = { active: "watching", triggered: "hit", cleared: "cleared" } as const;

function Rules({ take }: { take: TakeView }) {
  if (take.killConditions.length === 0) return null;
  return (
    <section className={s.rules} aria-label="Exit rules">
      <p className={s.rulesLabel}>
        <span>[ Sells when ]</span>
        <span>any one is hit</span>
      </p>
      {take.killConditions.map((k) => {
        const r = ruleHeadline(k.condition);
        return (
          <div key={k.id} className={`${s.rule} ${k.status === "cleared" ? s.ruleCleared : ""}`}>
            <span className={s.ruleBig}>{r.big}</span>
            <span className={s.ruleText}>{r.text}</span>
            <span className={`${s.ruleState} ${k.status === "triggered" ? s.ruleHit : ""}`}>{RULE_STATE[k.status]}</span>
            <span className={s.ruleWhere} title={k.moduleAddress}>
              {k.enforcement === "onchain" ? `smart contract${k.moduleAddress ? ` ${k.moduleAddress}` : ""}` : "checked by the agent"}
              {k.triggeredAt ? ` · hit ${formatTime(k.triggeredAt)}` : ""}
            </span>
          </div>
        );
      })}
    </section>
  );
}

const LEG_TONE = { open: "good", failed: "bad", executing: "warn", exited: "neutral", planned: "neutral" } as const;

function Positions({ take }: { take: TakeView }) {
  return (
    <Card title="Positions" aside={<span className="muted small">{take.legs.length}</span>}>
      {take.legs.length === 0 ? (
        <p className="muted">None yet.</p>
      ) : (
        <ul className={s.legs}>
          {take.legs.map((l) => (
            <li key={l.id} className={s.leg} title={l.gainsIfRight}>
              <div className={s.legName}>
                <strong>{l.asset}</strong>
                <small>
                  {l.action} · {l.venue.replace(/_/g, " ")}
                </small>
              </div>
              <div className="row">
                <span className="mono">
                  {formatPct(l.weight, 0)}
                  {l.amountUsd !== undefined ? ` · ${formatUsd(l.amountUsd)}` : ""}
                </span>
                <Badge tone={LEG_TONE[l.status]}>{l.status}</Badge>
              </div>
              <div className={s.bar} aria-hidden>
                <span style={{ width: `${l.weight * 100}%` }} />
              </div>
              {l.exitRoute && (
                <p className={s.route}>
                  exit {l.exitRoute.assets.join(" → ")} · {l.exitRoute.venue.replace(/_/g, " ")} · max slip {(l.exitRoute.maxSlippageBps / 100).toFixed(2)}%
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

const HCS_LABEL: Record<string, string> = {
  THESIS_COMMITTED: "Thesis recorded",
  THESIS: "Thesis recorded",
  PLAN: "Plan confirmed",
  PLAN_CONFIRMED: "Plan confirmed",
  TAKE_OPENED: "Hunch opened",
  LEG_EXECUTED: "Position bought",
  EXECUTION: "Order recorded",
  EVIDENCE: "Evidence recorded",
  CONVICTION: "Conviction updated",
  TRIM: "Trimmed",
  EXIT: "Sold",
  TAKE_CLOSED: "Hunch closed",
  POSTMORTEM: "Post-mortem",
};

type Row = { at: string; text: string; tags: { t: string; tone?: "good" | "bad" | "warn" | "neutral" | "info" }[]; ref?: string; href?: string };

function Activity({ take, hcs }: { take: TakeView; hcs: HcsResponse | null }) {
  const rows: Row[] = [
    ...take.executions.map((e) => {
      const simulated = e.dryRun || e.status === "simulated" || e.status === "dry_run";
      return {
        at: e.createdAt,
        text: e.kind === "asyncIntent" ? "Intent submitted" : e.kind === "evm" ? "Contract call" : "Hedera transaction",
        tags: simulated ? [{ t: "dry-run", tone: "warn" as const }] : [{ t: e.status.replace(/_/g, " "), tone: e.status === "failed" ? ("bad" as const) : e.status === "settled" ? ("good" as const) : ("neutral" as const) }],
        ref: e.txId ? shortHash(e.txId, 14, 6) : (e.error ?? e.stepId),
        href: e.hashscanUrl,
      };
    }),
    ...(hcs?.entries ?? []).map((e) => ({
      at: e.timestamp,
      text: `${HCS_LABEL[e.type] ?? e.type.replace(/_/g, " ").toLowerCase()}${typeof e.body?.value === "number" ? ` to ${formatPct(e.body.value)}` : ""} · HCS #${e.seq}`,
      tags: [...(e.dryRun ? [{ t: "dry-run", tone: "warn" as const }] : [{ t: "on-chain", tone: "good" as const }]), ...(!e.valid ? [{ t: "invalid", tone: "bad" as const }] : [])],
      ref: e.hash ? shortHash(e.hash, 12, 6) : undefined,
    })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  return (
    <Card
      title="Activity"
      aside={
        hcs?.topicId ? (
          <span className="small">
            topic <code>{hcs.topicId}</code>
            {hcs.topicUrl && (
              <>
                {" · "}
                <a href={hcs.topicUrl} target="_blank" rel="noreferrer">
                  HashScan ↗
                </a>
              </>
            )}
          </span>
        ) : undefined
      }
    >
      {hcs?.mirrorError && <Notice tone="warn">Mirror node unavailable: showing locally recorded messages only.</Notice>}
      {rows.length === 0 ? (
        <p className="muted">Nothing yet.</p>
      ) : (
        <ul className={s.log}>
          {rows.map((r, i) => (
            <li key={i}>
              <time>{formatShortTime(r.at)}</time>
              <span>
                {r.text}
                {r.ref && (
                  <>
                    {" "}
                    {r.href ? (
                      <a href={r.href} target="_blank" rel="noreferrer">
                        <code>{r.ref}</code> ↗
                      </a>
                    ) : (
                      <code>{r.ref}</code>
                    )}
                  </>
                )}
              </span>
              <span className={s.logTags}>
                {r.tags.map((t) => (
                  <Badge key={t.t} tone={t.tone}>
                    {t.t}
                  </Badge>
                ))}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
