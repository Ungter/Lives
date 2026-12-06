"use client";
// /takes: every hunch as a card with its live morph tile.

import { ArrowUpRight, Plus } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { MorphView } from "@/components/morph/MorphView";
import { DigitSwap } from "@/components/motion/digit-swap";
import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { api, type TakeSummary } from "@/lib/api";
import { EASE_OUT, SPRING_LAYOUT } from "@/lib/ease";
import { formatTime, formatUsd, shortId } from "@/lib/format";
import { cn } from "@/lib/utils";
import { StatusPill } from "./StatusPill";
import { ErrorBanner } from "./ui";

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
type FilterKey = (typeof FILTERS)[number]["key"];

const label = "font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground";

export function TakeList() {
  const reduce = useReducedMotion() ?? false;
  const [takes, setTakes] = useState<TakeSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [filter, setFilter] = useState<FilterKey>("all");

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .listTakes()
        .then((t) => {
          if (!alive) return;
          setTakes(t);
          setError(null);
        })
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

  const stats = [
    { k: "Open", v: open.length, s: `${formatUsd(open.reduce((a, t) => a + t.amountUsd, 0))} committed` },
    { k: "Waiting", v: all.filter(isWaiting).length, s: "armed or needs approval" },
    { k: "Closed", v: all.filter(isClosed).length, s: "sold or expired" },
    { k: "Total", v: all.length, s: `${formatUsd(all.reduce((a, t) => a + t.amountUsd, 0))} written` },
  ];

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <span className={label}>Your hunches</span>
          <h1 className="mt-1">Hunches</h1>
        </div>
        <Link className="btn primary" href="/new">
          <Plus className="size-4" /> New hunch
        </Link>
      </div>

      <div className="grid grid-cols-2 border border-line bg-panel md:grid-cols-4">
        {stats.map((st, i) => (
          <div key={st.k} className={cn("flex flex-col gap-1 p-4", i > 0 && "border-l border-line", i === 2 && "max-md:border-l-0 max-md:border-t", i === 3 && "max-md:border-t")}>
            <span className={label}>{st.k}</span>
            <DigitSwap value={st.v} className="font-heading text-[34px] font-semibold leading-none tracking-[-0.03em] text-ink" />
            <small className="text-[12.5px] text-muted-foreground">{st.s}</small>
          </div>
        ))}
      </div>

      <ErrorBanner error={error} />

      <Tabs value={filter} onValueChange={(v) => setFilter(v as FilterKey)} variant="underline">
        <TabsList aria-label="Filter hunches" className="border-b border-line">
          {FILTERS.map((f) => (
            <TabsTrigger key={f.key} value={f.key} indicatorClassName="bg-brand" className="gap-2 font-mono text-[12px] uppercase tracking-[0.06em]">
              {f.label}
              <span className="text-[11px] opacity-70">{all.filter(f.test).length}</span>
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {!takes && !error && (
        <div className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(300px,1fr))]">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-56 animate-pulse border border-line bg-panel" />
          ))}
        </div>
      )}

      {takes && shown.length === 0 && (
        <div className="border border-dashed border-line-2 p-10 text-center text-muted-foreground">
          {all.length === 0 ? "No hunches yet. " : "Nothing here. "}
          <Link href="/new" className="text-brand underline-offset-4 hover:underline">
            Write one
          </Link>
        </div>
      )}

      {shown.length > 0 && (
        <motion.ul layout className="m-0 grid list-none gap-4 p-0 [grid-template-columns:repeat(auto-fill,minmax(300px,1fr))]">
          <AnimatePresence initial={false} mode="popLayout">
            {shown.map((t, i) => (
              <motion.li
                key={t.id}
                layout
                initial={reduce ? false : { opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
                transition={reduce ? { duration: 0 } : { opacity: { duration: 0.2, ease: EASE_OUT, delay: Math.min(i, 8) * 0.03 }, y: SPRING_LAYOUT, layout: SPRING_LAYOUT }}
              >
                <TakeCard take={t} />
              </motion.li>
            ))}
          </AnimatePresence>
        </motion.ul>
      )}
    </div>
  );
}

function TakeCard({ take: t }: { take: TakeSummary }) {
  const dir = t.direction;
  return (
    <article className="group relative flex h-full flex-col border border-line bg-panel shadow-[var(--shadow)] transition-[border-color,transform] duration-200 hover:-translate-y-0.5 hover:border-ink">
      {/* the take's morph tile (renders nothing until its morph exists) */}
      <div className="empty:hidden [&:not(:empty)]:border-b [&:not(:empty)]:border-line">
        <MorphView takeId={t.id} variant="card" />
      </div>
      <div className="flex flex-1 flex-col gap-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <StatusPill status={t.displayStatus} />
          <span className="font-mono text-[11px] text-muted-foreground">#{shortId(t.id)}</span>
        </div>
        <h2 className="m-0 font-heading text-[21px] font-semibold leading-[1.15] tracking-[-0.02em]">
          {/* stretched link: the whole card opens the hunch */}
          <Link href={`/takes/${t.id}`} className="text-ink after:absolute after:inset-0 after:content-[''] hover:text-ink">
            {t.text}
          </Link>
        </h2>
        <div className="mt-auto flex flex-wrap items-end justify-between gap-2 border-t border-line pt-3">
          <div className="flex flex-col gap-1">
            <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
              {dir && <span className={cn(dir === "long" ? "text-good" : dir === "short" ? "text-bad" : "text-info")}>{dir} · </span>}
              {t.legCount} position{t.legCount === 1 ? "" : "s"} · {t.network}
            </span>
            <span className="text-[12px] text-muted-foreground">
              {formatTime(t.createdAt)}
              {t.closedAt ? ` → ${formatTime(t.closedAt)}` : ""}
            </span>
          </div>
          <span className="flex items-center gap-1 font-heading text-xl font-semibold tracking-[-0.02em] text-ink">
            {formatUsd(t.amountUsd)}
            <ArrowUpRight aria-hidden className="size-4 text-muted-foreground transition-colors group-hover:text-brand" />
          </span>
        </div>
      </div>
    </article>
  );
}
