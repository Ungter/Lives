"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api, type TakeSummary } from "@/lib/api";
import { formatTime, formatUsd, shortId } from "@/lib/format";
import s from "./take.module.css";
import { Badge, ErrorBanner, Spinner, StatusBadge } from "./ui";

const isOpen = (t: TakeSummary) => t.status === "open" || t.status === "partial";
const isWaiting = (t: TakeSummary) => t.status === "armed" || t.displayStatus === "awaiting_approval";
const isClosed = (t: TakeSummary) => t.status === "closed" || t.status === "rejected" || t.status === "expired";

const FILTERS = [
  { key: "all", label: "All", test: () => true },
  { key: "open", label: "Open", test: isOpen },
  { key: "waiting", label: "Waiting", test: isWaiting },
  { key: "draft", label: "Drafts", test: (t: TakeSummary) => t.status === "draft" && !isWaiting(t) },
  { key: "closed", label: "Closed", test: isClosed },
] as const;

export function TakeList() {
  const router = useRouter();
  const [takes, setTakes] = useState<TakeSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["key"]>("all");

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

  const all = takes ?? [];
  const test = FILTERS.find((f) => f.key === filter)!.test;
  const shown = all.filter(test);
  const open = all.filter(isOpen);

  return (
    <div className={s.page}>
      <div className={s.head}>
        <h1>Hunches</h1>
        <Link className="btn primary" href="/new">
          New hunch
        </Link>
      </div>

      <div className={s.stats}>
        <div className={s.stat}>
          <span>Open</span>
          <b>{open.length}</b>
          <small>{formatUsd(open.reduce((a, t) => a + t.amountUsd, 0))} committed</small>
        </div>
        <div className={s.stat}>
          <span>Waiting</span>
          <b>{all.filter(isWaiting).length}</b>
          <small>armed or needs approval</small>
        </div>
        <div className={s.stat}>
          <span>Closed</span>
          <b>{all.filter(isClosed).length}</b>
          <small>sold or expired</small>
        </div>
        <div className={s.stat}>
          <span>Total</span>
          <b>{all.length}</b>
          <small>{formatUsd(all.reduce((a, t) => a + t.amountUsd, 0))} written</small>
        </div>
      </div>

      <ErrorBanner error={error} />

      <div className={s.filters} role="tablist" aria-label="Filter hunches">
        {FILTERS.map((f) => (
          <button key={f.key} role="tab" aria-selected={filter === f.key} onClick={() => setFilter(f.key)}>
            {f.label}
            <span>{all.filter(f.test).length}</span>
          </button>
        ))}
      </div>

      {!takes && !error && <Spinner />}
      {takes && shown.length === 0 && (
        <div className={s.empty}>
          {all.length === 0 ? "No hunches yet. " : "Nothing here. "}
          <Link href="/new">Write one</Link>
        </div>
      )}
      {shown.length > 0 && (
        <table className={s.table}>
          <thead>
            <tr>
              <th>Hunch</th>
              <th>Status</th>
              <th className={s.hideSm}>Side</th>
              <th className={`${s.num} ${s.hideSm}`}>Positions</th>
              <th className={s.hideSm}>Network</th>
              <th className={s.num}>Amount</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((t) => (
              <tr key={t.id} onClick={() => router.push(`/takes/${t.id}`)}>
                <td className={s.hunch}>
                  <Link href={`/takes/${t.id}`} onClick={(e) => e.stopPropagation()}>
                    {t.text}
                  </Link>
                  <small>
                    #{shortId(t.id)} · {formatTime(t.createdAt)}
                    {t.closedAt ? ` → ${formatTime(t.closedAt)}` : ""}
                  </small>
                </td>
                <td>
                  <StatusBadge status={t.displayStatus} />
                </td>
                <td className={s.hideSm}>{t.direction ? <Badge tone={t.direction === "long" ? "good" : t.direction === "short" ? "bad" : "info"}>{t.direction}</Badge> : "—"}</td>
                <td className={`${s.num} ${s.hideSm}`}>{t.legCount}</td>
                <td className={s.hideSm}>
                  <Badge>{t.network}</Badge>
                </td>
                <td className={s.num}>{formatUsd(t.amountUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
