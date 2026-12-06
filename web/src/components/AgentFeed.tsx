"use client";
// What the agent is doing, live: the current phase, the most recent actions (tool calls, thinking, notes) with their summaries
// and status, and a collapsed "+N earlier" bar for the rest. Built on beUI's agent primitives (ThinkingShimmer, IconSwap,
// AgentDisclosure) and its motion tokens. Used by /new (one run at a time) and /takes/[id] (every run on the take).

import { AlertTriangle, Brain, Check, ChevronDown, CircleDot, LoaderCircle, MessageSquare, Sparkles, Wrench, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useState } from "react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { IconSwap } from "@/components/agents/icon-swap";
import { ThinkingShimmer } from "@/components/agents/loading-states/thinking-shimmer";
import { TextShimmer } from "@/components/motion/text-shimmer";
import type { AgentPhase, AgentStep } from "@/lib/api";
import { EASE_OUT, SPRING_LAYOUT, SPRING_SWAP } from "@/lib/ease";
import { cn } from "@/lib/utils";

export const PHASE_LABEL: Record<AgentPhase, string> = {
  intake: "Intake",
  thesis: "Thesis",
  plan: "Basket",
  skeptic: "Skeptic",
  morph: "Morph",
  execute: "Execute",
  rules: "Exit rules",
  monitor: "Monitor",
};

export interface AgentFeedProps {
  steps: readonly AgentStep[];
  /** The run is in progress: the header shimmers with the current phase. */
  live?: boolean;
  /** Shown while live before the first step arrives. */
  startingLabel?: string;
  /** Header text once the run is over (default: a count of what it did). */
  doneLabel?: string;
  /** How many of the latest actions stay visible. */
  recent?: number;
  /** Show the phase rail. */
  phases?: boolean;
  emptyText?: string;
  className?: string;
}

export function AgentFeed({ steps, live = false, startingLabel = "Starting the agent…", doneLabel, recent = 5, phases: showPhases = true, emptyText = "No agent activity yet.", className }: AgentFeedProps) {
  const reduce = useReducedMotion() ?? false;
  const [showEarlier, setShowEarlier] = useState(false);
  const phases = steps.filter((s) => s.kind === "phase");
  const actions = steps.filter((s) => s.kind !== "phase");
  const current = [...phases].reverse().find((p) => p.status === "running") ?? phases.at(-1);
  const latest = actions.slice(-recent);
  const earlier = actions.slice(0, Math.max(0, actions.length - recent));
  const tools = actions.filter((a) => a.kind === "tool").length;
  const errors = steps.filter((s) => s.status === "error").length;
  const runningAction = [...actions].reverse().find((a) => a.status === "running");
  const totalMs = steps.reduce((sum, s) => sum + (s.kind === "phase" ? (s.durationMs ?? 0) : 0), 0);

  const headline = live ? (runningAction?.title ?? current?.title ?? startingLabel) : (doneLabel ?? summaryOf(actions.length, tools, errors, totalMs));

  return (
    <div className={cn("min-w-0 text-sm", className)} aria-busy={live}>
      <div className="flex min-h-7 items-center gap-2" role="status">
        <span aria-hidden className="grid size-5 shrink-0 place-items-center text-brand">
          <IconSwap id={live ? "live" : errors ? "error" : "done"}>
            {live ? <PulseDot /> : errors ? <AlertTriangle className="size-4 text-bad" /> : <Check className="size-4 text-good" strokeWidth={2.2} />}
          </IconSwap>
        </span>
        <span className="min-w-0 flex-1 truncate">
          {live ? <ThinkingShimmer className="text-ink">{headline}</ThinkingShimmer> : <span className="font-medium text-ink">{headline}</span>}
        </span>
        {current && (
          <span className="hidden shrink-0 font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground sm:inline">
            {PHASE_LABEL[current.phase] ?? current.phase}
          </span>
        )}
      </div>

      {showPhases && phases.length > 0 && <PhaseRail phases={phases} live={live} />}

      {actions.length === 0 ? (
        !live && <p className="m-0 mt-2 pl-7 text-muted-foreground">{emptyText}</p>
      ) : (
        <div className="mt-2 border-l border-line pl-3 ml-2.5">
          {earlier.length > 0 && (
            <>
              <button
                type="button"
                aria-expanded={showEarlier}
                onClick={() => setShowEarlier((v) => !v)}
                className="group mb-1 flex h-7 w-full items-center gap-2 px-1.5 text-left font-mono text-[11.5px] uppercase tracking-[0.06em] text-muted-foreground outline-none transition-colors hover:bg-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-ink"
              >
                <span className="border border-dashed border-line-2 px-1.5 py-px group-hover:border-ink">+{earlier.length} earlier</span>
                <motion.span animate={{ rotate: showEarlier ? 180 : 0 }} transition={reduce ? { duration: 0 } : SPRING_SWAP} className="inline-flex">
                  <ChevronDown className="size-3.5" />
                </motion.span>
              </button>
              <AgentDisclosure open={showEarlier}>
                <div role="list" className="space-y-0.5 pb-1 opacity-80">
                  {earlier.map((s) => (
                    <div role="listitem" key={s.id}>
                      <StepRow step={s} />
                    </div>
                  ))}
                </div>
              </AgentDisclosure>
            </>
          )}
          <div role="list" className="space-y-0.5">
            <AnimatePresence mode="popLayout" initial={false}>
              {latest.map((s) => (
                <motion.div
                  role="listitem"
                  layout="position"
                  key={s.id}
                  initial={reduce ? { opacity: 1 } : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduce ? { opacity: 0 } : { opacity: 0, y: -3 }}
                  transition={reduce ? { duration: 0 } : { opacity: { duration: 0.18, ease: EASE_OUT }, y: SPRING_LAYOUT, layout: SPRING_LAYOUT }}
                >
                  <StepRow step={s} />
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        </div>
      )}
    </div>
  );
}

function summaryOf(actions: number, tools: number, errors: number, ms: number): string {
  const parts = [`${actions} step${actions === 1 ? "" : "s"}`];
  if (tools) parts.push(`${tools} tool call${tools === 1 ? "" : "s"}`);
  if (errors) parts.push(`${errors} error${errors === 1 ? "" : "s"}`);
  if (ms >= 1000) parts.push(formatMs(ms));
  return parts.join(" · ");
}

function formatMs(ms: number): string {
  const s = ms / 1000;
  return s < 10 ? `${s.toFixed(1)}s` : s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

function PulseDot() {
  const reduce = useReducedMotion() ?? false;
  return (
    <span className="relative grid size-3 place-items-center">
      <motion.span
        className="absolute inset-0 rounded-full bg-brand/30"
        animate={reduce ? undefined : { scale: [1, 1.8, 1], opacity: [0.6, 0, 0.6] }}
        transition={{ duration: 1.6, ease: "easeInOut", repeat: Number.POSITIVE_INFINITY }}
      />
      <span className="size-1.5 rounded-full bg-brand" />
    </span>
  );
}

function PhaseRail({ phases, live }: { phases: AgentStep[]; live: boolean }) {
  const reduce = useReducedMotion() ?? false;
  return (
    <ol className="m-0 mt-2 flex list-none flex-wrap gap-1.5 p-0 pl-7" aria-label="Phases">
      <AnimatePresence initial={false}>
        {phases.map((p) => {
          const running = p.status === "running" && live;
          return (
            <motion.li
              key={p.id}
              layout="position"
              initial={reduce ? false : { opacity: 0, scale: 0.92 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={reduce ? { duration: 0 } : SPRING_SWAP}
              title={p.summary ?? p.title}
              className={cn(
                "inline-flex h-6 items-center gap-1.5 border px-2 font-mono text-[10.5px] uppercase tracking-[0.07em]",
                running ? "border-brand bg-brand-soft text-brand" : p.status === "error" ? "border-bad/40 bg-bad-bg text-bad" : "border-line text-muted-foreground",
              )}
            >
              <span aria-hidden className="grid size-3 place-items-center">
                <IconSwap id={running ? "run" : p.status}>
                  {running ? (
                    <LoaderCircle className={cn("size-3", !reduce && "animate-spin")} />
                  ) : p.status === "error" ? (
                    <X className="size-3" />
                  ) : p.status === "running" ? (
                    <CircleDot className="size-3" />
                  ) : (
                    <Check className="size-3" strokeWidth={2.4} />
                  )}
                </IconSwap>
              </span>
              <span className="max-w-[16rem] truncate normal-case tracking-normal">{p.title}</span>
            </motion.li>
          );
        })}
      </AnimatePresence>
    </ol>
  );
}

function KindIcon({ step }: { step: AgentStep }) {
  const c = "size-4";
  switch (step.kind) {
    case "thinking":
      return <Brain className={c} />;
    case "tool":
      return <Wrench className={c} />;
    case "message":
      return <MessageSquare className={c} />;
    case "result":
      return <Sparkles className={c} />;
    case "error":
      return <AlertTriangle className={c} />;
    default:
      return <CircleDot className={c} />;
  }
}

function StepRow({ step }: { step: AgentStep }) {
  const reduce = useReducedMotion() ?? false;
  const [open, setOpen] = useState(false);
  const running = step.status === "running";
  const failed = step.status === "error" || step.kind === "error";
  const hasDetail = Boolean(step.tool?.input || step.tool?.output);
  const Title = hasDetail ? "button" : "div";

  return (
    <div className={cn("rounded-sm", failed && "bg-bad-bg/60")}>
      <Title
        {...(hasDetail ? { type: "button" as const, onClick: () => setOpen((v) => !v), "aria-expanded": open } : {})}
        className={cn(
          "grid w-full grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-2.5 px-1.5 py-1.5 text-left",
          hasDetail && "outline-none transition-colors hover:bg-surface focus-visible:outline-2 focus-visible:outline-ink",
        )}
      >
        <span aria-hidden className={cn("mt-0.5 grid size-4 place-items-center", failed ? "text-bad" : running ? "text-brand" : "text-muted-foreground")}>
          <IconSwap id={running ? "running" : failed ? "error" : "kind"}>
            {running ? <LoaderCircle className={cn("size-4", !reduce && "animate-spin")} /> : failed ? <X className="size-4" /> : <KindIcon step={step} />}
          </IconSwap>
        </span>
        <span className="min-w-0">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 leading-5">
            <span className={cn("font-medium", failed ? "text-bad" : "text-ink")}>{running ? <TextShimmer>{step.title}</TextShimmer> : step.title}</span>
            {step.tool?.name && <span className="max-w-full truncate bg-surface px-1.5 py-px font-mono text-[11px] text-muted-foreground">{step.tool.name}</span>}
          </span>
          {step.summary && <span className="mt-0.5 block text-[13px] leading-5 text-ink-2 [overflow-wrap:anywhere]">{step.summary}</span>}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 pt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
          {step.durationMs !== undefined && !running ? formatMs(step.durationMs) : null}
          {hasDetail && (
            <motion.span animate={{ rotate: open ? 180 : 0 }} transition={reduce ? { duration: 0 } : SPRING_SWAP} className="inline-flex">
              <ChevronDown className="size-3.5" />
            </motion.span>
          )}
        </span>
      </Title>
      {hasDetail && (
        <AgentDisclosure open={open}>
          <div className="space-y-1.5 px-1.5 pb-2 pl-8">
            {step.tool?.input && <Io label="input" text={step.tool.input} />}
            {step.tool?.output && <Io label="output" text={step.tool.output} />}
          </div>
        </AgentDisclosure>
      )}
    </div>
  );
}

function Io({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <span className="font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground">{label}</span>
      <pre className="m-0 mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap break-words border border-line bg-paper p-2 font-mono text-[11.5px] leading-[1.45] text-ink-2">
        {text.length > 2000 ? `${text.slice(0, 2000)}…` : text}
      </pre>
    </div>
  );
}
