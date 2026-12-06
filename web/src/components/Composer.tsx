"use client";
// /new: write a hunch and watch the agent work it, like a chat with an agent harness that keeps the harness out of the way.
// One transcript: your hunch, each agent run (live phase + latest actions), then what it needs from you (clarify, review,
// Skeptic objections) and what it did. All runs stream over api.stream* (demo mode simulates them).

import { ArrowRight, Clock, Coins, Gauge, RotateCcw, SlidersHorizontal, Timer } from "lucide-react";
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from "motion/react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { ApprovalCard, type ApprovalCardAnswers } from "@/components/agents/approval-card";
import { PromptInput } from "@/components/agents/prompt-input";
import { Button } from "@/components/motion/button";
import {
  api,
  ApiClientError,
  skepticFromError,
  type AgentStep,
  type ComposeInput,
  type Meta,
  type Profile,
  type SkepticView,
  type StreamHandlers,
  type TakeOutcome,
  type TakeView,
  type TriggerCondition,
} from "@/lib/api";
import { checkCost, clampInterval, formatHbar, formatInterval } from "@/lib/checks";
import { EASE_OUT, SPRING_LAYOUT } from "@/lib/ease";
import { formatUsd, RISK_DIAL, shortId } from "@/lib/format";
import { upsertStep } from "@/lib/steps";
import { cn } from "@/lib/utils";
import { AgentFeed } from "./AgentFeed";
import { CheckIntervalPicker } from "./CheckInterval";
import { ProposalReview, SkepticObjections } from "./ProposalReview";
import { StatusPill } from "./StatusPill";
import { ErrorBanner } from "./ui";

const EXAMPLES = ["Quantum computing stocks will have a strong Q1", "Memory chips stay in short supply", "Gold hits a new high", "AI keeps driving power demand"];
const MAX = 2000;
const DEFAULT_CHECK_SEC = 3_600;

type RunStatus = "running" | "done" | "error" | "stopped";
type Turn =
  | { id: string; kind: "user"; text: string; chips?: string[] }
  | { id: string; kind: "run"; label: string; steps: AgentStep[]; status: RunStatus }
  | { id: string; kind: "clarify"; take: TakeView; questions: string[]; answered?: boolean }
  | { id: string; kind: "review"; take: TakeView; resolved?: "confirmed" | "discarded" }
  | { id: string; kind: "skeptic"; take: TakeView; skeptic: SkepticView; resolved?: boolean }
  | { id: string; kind: "done"; outcome: TakeOutcome }
  | { id: string; kind: "error"; error: unknown };

let turnSeq = 0;
const nextId = () => `t${++turnSeq}`;
const label = "font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground";

/** initialText/initialAmount can come from a link (?text=&amount=). */
export function Composer({ initialText = "", initialAmount = "50" }: { initialText?: string; initialAmount?: string } = {}) {
  const reduce = useReducedMotion() ?? false;
  const [text, setText] = useState(initialText);
  const [amount, setAmount] = useState(initialAmount);
  const [dial, setDial] = useState<number | undefined>(undefined);
  const [checkSec, setCheckSec] = useState<number | null>(null);
  const [useCondition, setUseCondition] = useState(false);
  const [pair, setPair] = useState("HBAR/USD");
  const [op, setOp] = useState<"<" | ">">("<");
  const [level, setLevel] = useState("");
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    api
      .getProfile()
      .then((p) => alive && setProfile(p))
      .catch(() => undefined);
    api
      .meta()
      .then((m) => alive && setMeta(m))
      .catch(() => undefined);
    return () => {
      alive = false;
      abort.current?.abort();
    };
  }, []);

  // follow the transcript as it grows
  useEffect(() => {
    if (turns.length) bottom.current?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "end" });
  }, [turns.length, reduce]);

  const interval = checkSec ?? profile?.checkIntervalSec ?? DEFAULT_CHECK_SEC;
  const cost = checkCost(interval, meta?.checks);
  const started = turns.length > 0;
  const last = turns.at(-1);
  const finished = last?.kind === "done" || last?.kind === "error" || (last?.kind === "run" && last.status === "stopped") || (last?.kind === "review" && last.resolved === "discarded");

  const patch = (id: string, fn: (t: Turn) => Turn) => setTurns((ts) => ts.map((t) => (t.id === id ? fn(t) : t)));
  const push = (...add: Turn[]) => setTurns((ts) => [...ts, ...add]);

  /** One streamed agent run: a run turn that fills with steps, then the outcome (or the error, rethrown). */
  async function stream(runLabel: string, call: (h: StreamHandlers) => Promise<TakeOutcome>): Promise<TakeOutcome> {
    const id = nextId();
    const ctrl = new AbortController();
    abort.current = ctrl;
    push({ id, kind: "run", label: runLabel, steps: [], status: "running" });
    setBusy(true);
    try {
      const outcome = await call({
        signal: ctrl.signal,
        onStep: (step) => patch(id, (t) => (t.kind === "run" ? { ...t, steps: upsertStep(t.steps, step) } : t)),
      });
      patch(id, (t) => (t.kind === "run" ? { ...t, status: "done" } : t));
      return outcome;
    } catch (err) {
      const stopped = ctrl.signal.aborted;
      patch(id, (t) => (t.kind === "run" ? { ...t, status: stopped ? "stopped" : "error" } : t));
      throw err;
    } finally {
      setBusy(false);
      if (abort.current === ctrl) abort.current = null;
    }
  }

  function show(outcome: TakeOutcome) {
    if (outcome.kind === "needsClarification") push({ id: nextId(), kind: "clarify", take: outcome.take, questions: outcome.questions.length ? outcome.questions : outcome.take.questions });
    else if (outcome.kind === "draft") push({ id: nextId(), kind: "review", take: outcome.take });
    else push({ id: nextId(), kind: "done", outcome });
  }

  function fail(err: unknown) {
    if (err instanceof DOMException && err.name === "AbortError") return;
    push({ id: nextId(), kind: "error", error: err });
  }

  async function submit(value: string) {
    setFormError(null);
    const hunch = value.trim();
    if (hunch.length < 3) return setFormError("Write a few more words.");
    const amountUsd = Number(amount);
    if (!Number.isFinite(amountUsd) || amountUsd <= 0) return setFormError("Enter an amount above zero.");
    const input: ComposeInput = { text: hunch.slice(0, MAX), amountUsd, riskDial: dial, checkIntervalSec: clampInterval(interval) };
    if (useCondition) {
      const lvl = Number(level);
      if (!Number.isFinite(lvl) || lvl <= 0) return setFormError("Enter a trigger price above zero.");
      const condition: TriggerCondition = { pair: pair.trim().toUpperCase(), op, level: lvl };
      input.condition = condition;
    }
    const chips = [formatUsd(amountUsd, amountUsd % 1 ? 2 : 0), dial !== undefined ? RISK_DIAL[dial]!.name : null, `checks every ${formatInterval(interval)}`, input.condition ? `buys when ${input.condition.pair} ${input.condition.op} ${input.condition.level}` : null].filter((c): c is string => Boolean(c));
    setOptionsOpen(false);
    push({ id: nextId(), kind: "user", text: hunch, chips });
    try {
      show(await stream("Reading your hunch", (h) => api.streamCompose(input, h)));
    } catch (err) {
      fail(err);
    }
  }

  async function answer(turn: Extract<Turn, { kind: "clarify" }>, answers: ApprovalCardAnswers) {
    const parts = turn.questions.map((q, i) => ({ q, a: (answers[`q${i}`]?.custom ?? "").trim() })).filter((p) => p.a);
    const reply = parts.length === 1 ? parts[0]!.a : parts.map((p) => `${p.q}\n${p.a}`).join("\n\n");
    patch(turn.id, (t) => (t.kind === "clarify" ? { ...t, answered: true } : t));
    push({ id: nextId(), kind: "user", text: parts.map((p) => p.a).join(" · ") });
    try {
      show(await stream("Reading your answer", (h) => api.streamClarify(turn.take.id, reply, h)));
    } catch (err) {
      fail(err);
    }
  }

  async function confirm(take: TakeView, acknowledgeSkeptic: boolean, turnId: string) {
    patch(turnId, (t) => (t.kind === "review" ? { ...t, resolved: "confirmed" } : t.kind === "skeptic" ? { ...t, resolved: true } : t));
    try {
      show(await stream("Placing your hunch", (h) => api.streamConfirm(take.id, acknowledgeSkeptic ? { acknowledgeSkeptic: true } : {}, h)));
    } catch (err) {
      const skeptic = skepticFromError(err);
      if (skeptic && !acknowledgeSkeptic && skeptic.status !== "blocked") push({ id: nextId(), kind: "skeptic", take, skeptic });
      else if (skeptic) push({ id: nextId(), kind: "skeptic", take, skeptic, resolved: true }, { id: nextId(), kind: "error", error: err });
      else fail(err);
    }
  }

  async function discard(take: TakeView, turnId: string) {
    patch(turnId, (t) => (t.kind === "review" ? { ...t, resolved: "discarded" } : t.kind === "clarify" ? { ...t, answered: true } : t.kind === "skeptic" ? { ...t, resolved: true } : t));
    await api.exit(take.id).catch(() => undefined);
    push({ id: nextId(), kind: "error", error: new Error("Discarded. Nothing was bought.") });
  }

  function reset() {
    abort.current?.abort();
    setTurns([]);
    setText("");
    setFormError(null);
  }

  const dialInfo = dial !== undefined ? RISK_DIAL[dial] : undefined;

  return (
    <div className="mx-auto flex w-full max-w-[880px] flex-col gap-6 pb-10">
      <motion.header layout="position" transition={reduce ? { duration: 0 } : SPRING_LAYOUT} className={cn(started ? "pt-0" : "pt-[6vh]")}>
        <span className={label}>{started ? "New hunch" : "Step 1 · Write"}</span>
        {!started ? (
          <>
            <h1 className="mt-2">What&apos;s your hunch?</h1>
            <p className="m-0 max-w-[52ch] text-[17px] text-ink-2">Plain words. The agent turns it into a basket and exit rules, and you see the plan before anything is bought.</p>
          </>
        ) : null}
      </motion.header>

      {/* ---- transcript ---- */}
      <LayoutGroup>
        <div className="flex flex-col gap-5">
          <AnimatePresence initial={false}>
            {turns.map((turn) => (
              <motion.div
                key={turn.id}
                layout="position"
                initial={reduce ? false : { opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={reduce ? { duration: 0 } : { opacity: { duration: 0.22, ease: EASE_OUT }, y: SPRING_LAYOUT, layout: SPRING_LAYOUT }}
              >
                <TurnView turn={turn} busy={busy} profile={profile} onAnswer={answer} onConfirm={confirm} onDiscard={discard} onStop={() => abort.current?.abort()} />
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      </LayoutGroup>

      {finished && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={reset} className="rounded-none border-ink font-mono text-xs uppercase tracking-[0.06em]">
            <RotateCcw className="size-3.5" /> New hunch
          </Button>
        </div>
      )}

      {/* ---- composer ---- */}
      {!started && (
        <div className="flex flex-col gap-3">
          {formError && <ErrorBanner error={new Error(formError)} />}
          <div>
            <PromptInput
              className="border-ink bg-panel shadow-[var(--shadow)] focus-within:border-brand"
              value={text}
              onValueChange={setText}
              onSubmit={(v) => submit(v)}
              loading={busy}
              onStop={() => abort.current?.abort()}
              minRows={3}
              maxRows={10}
              maxLength={MAX}
              autoFocus={!initialText}
              placeholder={EXAMPLES[0]}
              aria-label="Your hunch"
              labels={{ send: "Build the plan", stop: "Stop the agent", addToPrompt: "Options" }}
              actions={[
                { value: "risk", label: "What it may use", description: dialInfo ? dialInfo.name : "Your profile's risk dial", icon: <Gauge className="size-4" /> },
                { value: "checks", label: "Check interval", description: `Exit rules check every ${formatInterval(interval)}`, icon: <Timer className="size-4" /> },
                { value: "price", label: "Wait for a price", description: useCondition ? "On" : "Buy right away", icon: <Clock className="size-4" /> },
              ]}
              onAction={() => setOptionsOpen(true)}
              leadingAction={
                <label className="ml-1 inline-flex h-8 items-center gap-1 border border-line-2 bg-paper px-2 font-mono text-sm text-ink focus-within:border-brand">
                  <Coins aria-hidden className="size-3.5 text-muted-foreground" />
                  <span aria-hidden className="text-muted-foreground">$</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0.01"
                    step="any"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    aria-label="Amount in USD"
                    className="w-16 bg-transparent font-mono text-sm text-ink outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
                  />
                </label>
              }
            />
          </div>

          {/* what the agent will work with, as chips; tap to change */}
          <div className="flex flex-wrap items-center gap-1.5">
            <OptionChip icon={<Gauge className="size-3.5" />} onClick={() => setOptionsOpen((v) => !v)} active={optionsOpen}>
              {dialInfo ? dialInfo.name : `Risk: ${profile ? (RISK_DIAL[profile.riskDial]?.name ?? "profile") : "profile default"}`}
            </OptionChip>
            <OptionChip icon={<Timer className="size-3.5" />} onClick={() => setOptionsOpen((v) => !v)} active={optionsOpen}>
              Checks every {formatInterval(interval)} · {formatHbar(cost.hbarPerDay)} ℏ/day
            </OptionChip>
            <OptionChip icon={<Clock className="size-3.5" />} onClick={() => setOptionsOpen((v) => !v)} active={optionsOpen}>
              {useCondition && Number(level) > 0 ? `Buys when ${pair} ${op} ${level}` : "Buys right away"}
            </OptionChip>
            <button type="button" onClick={() => setOptionsOpen((v) => !v)} className="ml-auto inline-flex h-7 items-center gap-1.5 px-1 font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground hover:text-ink" aria-expanded={optionsOpen}>
              <SlidersHorizontal className="size-3.5" /> {optionsOpen ? "Hide options" : "Options"}
            </button>
          </div>

          <AgentDisclosure open={optionsOpen}>
            <div className="grid gap-5 border border-line bg-panel p-5">
              <section>
                <h3 className={cn(label, "m-0 mb-2")}>What it may use</h3>
                <Segmented
                  value={dial === undefined ? "default" : String(dial)}
                  onChange={(v) => setDial(v === "default" ? undefined : Number(v))}
                  options={[{ value: "default", label: "Default" }, ...RISK_DIAL.map((d) => ({ value: String(d.value), label: d.name }))]}
                />
                <p className="m-0 mt-2 text-[13px] text-muted-foreground">{dialInfo ? dialInfo.allows : `Your profile setting${profile ? `: ${RISK_DIAL[profile.riskDial]?.name ?? profile.riskDial}` : ""}.`}</p>
              </section>
              <section>
                <h3 className={cn(label, "m-0 mb-2")}>How often your exit rules check themselves on-chain</h3>
                <CheckIntervalPicker key={profile?.checkIntervalSec ?? "none"} value={interval} onChange={setCheckSec} checks={meta?.checks} profileDefault={profile?.checkIntervalSec} />
              </section>
              <section>
                <h3 className={cn(label, "m-0 mb-2")}>Wait for a price</h3>
                <label className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
                  <input type="checkbox" checked={useCondition} onChange={(e) => setUseCondition(e.target.checked)} className="size-4 accent-[var(--brand)]" />
                  <span>Only buy when</span>
                  <input
                    type="text"
                    aria-label="price pair"
                    value={pair}
                    onChange={(e) => setPair(e.target.value)}
                    disabled={!useCondition}
                    className="h-9 w-28 border border-line-2 bg-paper px-2 font-mono text-sm text-ink outline-none focus:border-brand disabled:opacity-50"
                  />
                  <select aria-label="operator" value={op} onChange={(e) => setOp(e.target.value as "<" | ">")} disabled={!useCondition} className="h-9 border border-line-2 bg-paper px-2 text-sm text-ink outline-none focus:border-brand disabled:opacity-50">
                    <option value="<">falls below</option>
                    <option value=">">rises above</option>
                  </select>
                  <input
                    type="number"
                    aria-label="trigger price"
                    min="0"
                    step="any"
                    value={level}
                    onChange={(e) => setLevel(e.target.value)}
                    placeholder="0.05"
                    disabled={!useCondition}
                    className="h-9 w-28 border border-line-2 bg-paper px-2 font-mono text-sm text-ink outline-none focus:border-brand disabled:opacity-50"
                  />
                </label>
              </section>
            </div>
          </AgentDisclosure>

          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className={label}>Try</span>
            {EXAMPLES.slice(1).map((ex) => (
              <button key={ex} type="button" onClick={() => setText(ex)} className="border border-dashed border-line-2 px-2.5 py-1 text-ink-2 transition-colors hover:border-ink hover:text-ink">
                {ex}
              </button>
            ))}
          </div>
          {profile && <p className="m-0 text-[13px] text-muted-foreground">Over {formatUsd(profile.autonomyThresholdUsd, 0)} waits for your approval before it buys.</p>}
        </div>
      )}
      <div ref={bottom} />
    </div>
  );
}

function OptionChip({ icon, children, onClick, active }: { icon: React.ReactNode; children: React.ReactNode; onClick: () => void; active?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex h-7 max-w-full items-center gap-1.5 border px-2.5 text-[12.5px] text-ink-2 transition-colors hover:border-ink hover:text-ink",
        active ? "border-ink bg-surface" : "border-line-2",
      )}
    >
      <span aria-hidden className="text-muted-foreground">
        {icon}
      </span>
      <span className="truncate">{children}</span>
    </button>
  );
}

function Segmented({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: { value: string; label: string }[] }) {
  const reduce = useReducedMotion() ?? false;
  return (
    <LayoutGroup id="risk-dial">
      <div role="radiogroup" className="flex flex-wrap gap-1.5">
        {options.map((o) => {
          const on = o.value === value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onChange(o.value)}
              className={cn(
                "relative inline-flex h-9 items-center border px-3 font-mono text-[11.5px] font-medium uppercase tracking-[0.06em] transition-colors",
                on ? "border-ink text-paper" : "border-line-2 text-ink-2 hover:border-ink hover:text-ink",
              )}
            >
              {on && <motion.span layoutId="seg-pill" className="absolute inset-0 bg-ink" transition={reduce ? { duration: 0 } : SPRING_LAYOUT} />}
              <span className="relative">{o.label}</span>
            </button>
          );
        })}
      </div>
    </LayoutGroup>
  );
}

// ---- transcript turns ------------------------------------------------------------------------------------------------------

interface TurnProps {
  turn: Turn;
  busy: boolean;
  profile: Profile | null;
  onAnswer: (turn: Extract<Turn, { kind: "clarify" }>, answers: ApprovalCardAnswers) => void;
  onConfirm: (take: TakeView, acknowledgeSkeptic: boolean, turnId: string) => void;
  onDiscard: (take: TakeView, turnId: string) => void;
  onStop: () => void;
}

function TurnView({ turn, busy, profile, onAnswer, onConfirm, onDiscard, onStop }: TurnProps) {
  switch (turn.kind) {
    case "user":
      return (
        <div className="flex justify-end">
          <div className="max-w-[min(100%,620px)] border border-ink bg-ink px-4 py-3 text-paper">
            <p className="m-0 font-heading text-[19px] font-medium leading-snug tracking-[-0.015em]">{turn.text}</p>
            {turn.chips && turn.chips.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {turn.chips.map((c) => (
                  <span key={c} className="border border-paper/25 px-1.5 py-px font-mono text-[10.5px] uppercase tracking-[0.06em] text-paper/75">
                    {c}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      );

    case "run":
      return (
        <AgentTurn>
          <AgentFeed
            steps={turn.steps}
            live={turn.status === "running"}
            startingLabel={turn.label}
            doneLabel={turn.status === "stopped" ? "Stopped" : turn.status === "error" ? "The run failed" : undefined}
          />
          {turn.status === "running" && (
            <button type="button" onClick={onStop} className="mt-2 ml-7 font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground hover:text-bad">
              Stop
            </button>
          )}
        </AgentTurn>
      );

    case "clarify":
      return (
        <AgentTurn>
          <p className="m-0 mb-3 text-[15px] text-ink-2">I need one more detail before I can build a basket.</p>
          <ApprovalCard
            className="border border-line bg-panel"
            questions={turn.questions.map((q, i) => ({ id: `q${i}`, title: q, allowCustom: true, customPlaceholder: "Your answer" }))}
            status={turn.answered ? "answered" : busy ? "submitting" : "pending"}
            submitLabel="Send"
            onSubmit={(answers) => onAnswer(turn, answers)}
            onDismiss={turn.answered ? undefined : () => onDiscard(turn.take, turn.id)}
            labels={{ dismiss: "Discard this hunch" }}
            result="Answered"
          />
        </AgentTurn>
      );

    case "review": {
      const take = turn.take;
      const needsApproval = profile !== null && take.amountUsd > profile.autonomyThresholdUsd && !take.condition;
      const waiting = take.skeptic?.status === "needs_confirmation" && !take.skeptic.confirmedAt;
      const blocked = take.skeptic?.status === "blocked";
      return (
        <AgentTurn wide>
          <div className="mb-4">
            <span className={label}>Step 2 · Review the plan · #{shortId(take.id)}</span>
            <h2 className="mt-1 font-heading text-[clamp(24px,3vw,34px)] font-semibold leading-[1.05] tracking-[-0.03em]">{take.text}</h2>
            <p className="m-0 mt-1.5 font-mono text-xs uppercase tracking-[0.06em] text-muted-foreground">
              {formatUsd(take.amountUsd)} · {take.legs.length} position{take.legs.length === 1 ? "" : "s"}
              {take.thesis ? ` · ${take.thesis.horizonDays} days` : ""} · {take.network}
            </p>
          </div>
          <ProposalReview
            take={take}
            footer={
              <ApprovalCard
                className="border border-ink bg-panel"
                title={blocked ? "The Skeptic blocked this plan" : "Place this hunch?"}
                description={
                  blocked
                    ? "It has to be revised before it can run. Discard it and write the hunch again with more detail."
                    : [
                        needsApproval && profile ? `Above your ${formatUsd(profile.autonomyThresholdUsd, 0)} limit: it waits for your approval before buying.` : null,
                        take.condition ? `Buys only when ${take.condition.pair} ${take.condition.op === "<" ? "falls below" : "rises above"} ${take.condition.level}.` : null,
                        waiting ? "The Skeptic raised objections; you will be asked to confirm them." : null,
                        "Exit rules are installed on-chain before anything is bought.",
                      ]
                        .filter(Boolean)
                        .join(" ")
                }
                status={turn.resolved === "confirmed" ? "approved" : turn.resolved === "discarded" ? "rejected" : busy ? "submitting" : "pending"}
                approveLabel={
                  <>
                    Confirm <ArrowRight className="size-3.5" />
                  </>
                }
                onApprove={blocked ? undefined : () => onConfirm(take, false, turn.id)}
                onReject={() => onDiscard(take, turn.id)}
                labels={{ reject: "Discard", approved: "Confirmed", rejected: "Discarded", inputRequired: "Your call" }}
                result={turn.resolved === "confirmed" ? "Confirmed. The agent is placing it." : turn.resolved === "discarded" ? "Discarded" : undefined}
              />
            }
          />
        </AgentTurn>
      );
    }

    case "skeptic":
      return (
        <AgentTurn>
          <ApprovalCard
            className="border border-warn/50 bg-panel"
            title={turn.skeptic.status === "blocked" ? "The Skeptic blocked this plan" : "The Skeptic wants your confirmation"}
            description="A second agent reviewed the plan and raised these objections. Confirm only if you accept them."
            status={turn.resolved ? (turn.skeptic.status === "blocked" ? "rejected" : "approved") : busy ? "submitting" : "pending"}
            approveLabel="Confirm anyway"
            onApprove={turn.skeptic.status === "blocked" ? undefined : () => onConfirm(turn.take, true, turn.id)}
            onReject={() => onDiscard(turn.take, turn.id)}
            labels={{ reject: "Discard" }}
            result={turn.skeptic.status === "blocked" ? "Blocked: the plan has to be revised." : "Confirmed the objections"}
          >
            <SkepticObjections skeptic={turn.skeptic} legs={turn.take.legs} />
          </ApprovalCard>
        </AgentTurn>
      );

    case "done":
      return (
        <AgentTurn>
          <Done outcome={turn.outcome} />
        </AgentTurn>
      );

    case "error":
      return (
        <AgentTurn>
          {turn.error instanceof Error && !(turn.error instanceof ApiClientError) && turn.error.message.startsWith("Discarded") ? (
            <p className="m-0 text-[15px] text-muted-foreground">{turn.error.message}</p>
          ) : (
            <ErrorBanner error={turn.error} />
          )}
        </AgentTurn>
      );
  }
}

/** An agent message: a small mark in the gutter, content beside it. */
function AgentTurn({ children, wide }: { children: React.ReactNode; wide?: boolean }) {
  return (
    <div className={cn("grid grid-cols-[28px_minmax(0,1fr)] gap-3", wide && "sm:-mr-0")}>
      <span aria-hidden className="mt-0.5 grid size-7 place-items-center bg-brand font-heading text-sm font-bold text-white">
        H
      </span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

const HEADLINE: Record<string, string> = { executed: "Hunch placed", armed: "Waiting for the price", awaiting_approval: "Needs your approval", exited: "Closed" };

function Done({ outcome }: { outcome: TakeOutcome }) {
  const [current, setCurrent] = useState(outcome);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const take = current.take;

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      setCurrent(await api.approve(take.id));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const rows: [string, string][] = [["Plan recorded on Hedera", "done"]];
  if (current.kind === "executed") for (const l of take.legs) rows.push([`Bought ${l.asset}${l.amountUsd !== undefined ? ` · ${formatUsd(l.amountUsd)}` : ""}`, current.report.dryRun ? "simulated" : "sent"]);
  rows.push([`${take.killConditions.length} exit rules`, current.kind === "executed" ? "watching" : "ready"]);

  return (
    <div className="border border-line bg-panel p-5 shadow-[var(--shadow)]">
      <div className="flex items-center justify-between gap-3">
        <span className={label}>Step 3 · Hunch #{shortId(take.id)}</span>
        <StatusPill status={take.displayStatus} />
      </div>
      <h2 className="mt-2 font-heading text-[clamp(26px,3.4vw,40px)] font-semibold leading-none tracking-[-0.035em]">{HEADLINE[current.kind] ?? "Saved"}</h2>
      <p className="m-0 mt-2 text-[15px] text-ink-2">{take.text}</p>
      <ul className="m-0 mt-4 list-none p-0">
        {rows.map(([a, b], i) => (
          <li key={i} className="flex justify-between gap-3 border-t border-line py-2 text-[14px]">
            <span>{a}</span>
            <span className="font-mono text-xs uppercase tracking-[0.06em] text-muted-foreground">{b}</span>
          </li>
        ))}
      </ul>
      {current.kind === "executed" && current.report.dryRun && <p className="m-0 mt-2 text-[13px] text-muted-foreground">Dry-run: nothing was sent to the network.</p>}
      {current.kind === "awaiting_approval" && (
        <div className="mt-4 flex flex-col gap-2">
          <ErrorBanner error={error} />
          <div className="flex flex-wrap items-center gap-2">
            <button className="btn primary" disabled={busy} onClick={() => void approve()}>
              {busy ? "Approving…" : "Approve"}
            </button>
            <span className="text-[13px] text-muted-foreground">Wallet signing is not wired yet.</span>
          </div>
        </div>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <Link className="btn primary" href={`/takes/${take.id}`}>
          Open hunch
        </Link>
      </div>
    </div>
  );
}
