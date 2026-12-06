"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, type TakeSummary } from "@/lib/api";
import { formatTime, formatUsd } from "@/lib/format";
import { Badge, Card, ErrorBanner, Spinner, StatusBadge } from "./ui";

const FILTERS = ["all", "open", "armed", "draft", "closed"] as const;

export function TakeList() {
  const [takes, setTakes] = useState<TakeSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>("all");

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .listTakes()
        .then((t) => alive && (setTakes(t), setError(null)))
        .catch((e) => alive && setError(e));
    void load();
    const timer = setInterval(load, 10_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  const shown = takes?.filter((t) => filter === "all" || t.status === filter || (filter === "open" && t.status === "partial")) ?? [];

  return (
    <div className="stack">
      <div className="row between wrap">
        <h1>Takes</h1>
        <Link className="btn primary" href="/new">
          New take
        </Link>
      </div>
      <ErrorBanner error={error} />
      <div className="row wrap tabs" role="tablist">
        {FILTERS.map((f) => (
          <button key={f} role="tab" aria-selected={filter === f} className={`tab ${filter === f ? "active" : ""}`} onClick={() => setFilter(f)}>
            {f}
          </button>
        ))}
      </div>
      {!takes && !error && <Spinner />}
      {takes && shown.length === 0 && (
        <Card>
          <p className="muted">
            {takes.length === 0 ? "No takes yet. " : "Nothing matches this filter. "}
            <Link href="/new">Compose one</Link>.
          </p>
        </Card>
      )}
      {shown.length > 0 && (
        <div className="take-grid">
          {shown.map((t) => (
            <Link key={t.id} href={`/takes/${t.id}`} className="take-card">
              <div className="row between">
                <StatusBadge status={t.displayStatus} />
                <span className="muted small">{formatTime(t.createdAt)}</span>
              </div>
              <p className="take-text">“{t.text}”</p>
              <div className="row wrap muted small">
                <span>{formatUsd(t.amountUsd)}</span>
                {t.direction && <Badge tone={t.direction === "long" ? "good" : t.direction === "short" ? "bad" : "info"}>{t.direction}</Badge>}
                <span>
                  {t.legCount} leg{t.legCount === 1 ? "" : "s"}
                </span>
                <Badge>{t.network}</Badge>
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
