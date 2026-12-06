"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiClientError, type ComposeInput, type Profile, type TakeOutcome, type TakeView, type TriggerCondition } from "@/lib/api";
import { formatUsd, RISK_DIAL, shortId } from "@/lib/format";
import s from "./composer.module.css";
import { ProposalReview } from "./ProposalReview";
import { Card, ErrorBanner, Notice, StatusBadge } from "./ui";

type Step =
  | { name: "form" }
  | { name: "clarify"; take: TakeView; questions: string[] }
  | { name: "review"; take: TakeView }
  | { name: "done"; outcome: TakeOutcome };

const EXAMPLES = ["Quantum computing stocks will have a strong Q1", "Memory chips stay in short supply", "Gold hits a new high", "AI keeps driving power demand"];
const MAX = 2000;

function Step({ n, label }: { n: number; label: string }) {
  return (
    <span className={s.step}>
      <b>Step {n}</b> of 3 · {label}
    </span>
  );
}

/** initialText/initialAmount can come from a link (?text=&amount=). */
export function Composer({ initialText = "", initialAmount = "50" }: { initialText?: string; initialAmount?: string } = {}) {
  const [text, setText] = useState(initialText);
  const [amount, setAmount] = useState(initialAmount);
  const [dial, setDial] = useState<number | undefined>(undefined);
  const [useCondition, setUseCondition] = useState(false);
  const [pair, setPair] = useState("HBAR/USD");
  const [op, setOp] = useState<"<" | ">">("<");
  const [level, setLevel] = useState("");
  const [answer, setAnswer] = useState("");
  const [step, setStep] = useState<Step>({ name: "form" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    api.getProfile().then(setProfile).catch(() => undefined);
  }, []);

  async function run(action: () => Promise<TakeOutcome>) {
    setBusy(true);
    setError(null);
    try {
      const outcome = await action();
      if (outcome.kind === "draft") setStep({ name: "review", take: outcome.take });
      else if (outcome.kind === "needsClarification") {
        setAnswer("");
        setStep({ name: "clarify", take: outcome.take, questions: outcome.questions });
      } else setStep({ name: "done", outcome });
      window.scrollTo({ top: 0 });
    } catch (err) {
      setError(err);
      // a rejected thesis is final for this take: go back to the form
      if (err instanceof ApiClientError && err.code === "thesis_rejected") setStep({ name: "form" });
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const amountUsd = Number(amount);
    if (!Number.isFinite(amountUsd) || amountUsd <= 0) return setError(new Error("Enter an amount above zero."));
    const input: ComposeInput = { text: text.trim(), amountUsd, riskDial: dial };
    if (useCondition) {
      const lvl = Number(level);
      if (!Number.isFinite(lvl) || lvl <= 0) return setError(new Error("Enter a trigger price above zero."));
      const condition: TriggerCondition = { pair: pair.trim().toUpperCase(), op, level: lvl };
      input.condition = condition;
    }
    void run(() => api.compose(input));
  }

  function reset() {
    setStep({ name: "form" });
    setError(null);
  }

  function discard(id: string) {
    setBusy(true);
    api
      .exit(id)
      .catch(() => undefined)
      .finally(() => {
        setBusy(false);
        reset();
      });
  }

  if (step.name === "done") return <Done outcome={step.outcome} onAgain={reset} />;

  if (step.name === "clarify") {
    return (
      <div className={`${s.wrap} ${s.narrow}`}>
        <div>
          <Step n={1} label="Write" />
          <h1 className={s.title}>One more detail</h1>
        </div>
        <blockquote className={s.quoteBox}>{step.take.text}</blockquote>
        {step.questions.map((q, i) => (
          <div key={i} className={s.ask}>
            <span>The agent asks</span>
            <p>{q}</p>
          </div>
        ))}
        <ErrorBanner error={error} />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api.clarify(step.take.id, answer.trim()));
          }}
          className="stack"
        >
          <div className={s.box}>
            <textarea className={s.text} value={answer} onChange={(e) => setAnswer(e.target.value)} rows={3} maxLength={MAX} required autoFocus aria-label="Your answer" placeholder="Your answer" />
          </div>
          <div className={s.actions}>
            <button className="btn primary" disabled={busy || answer.trim().length === 0}>
              {busy ? "Thinking…" : "Send"}
            </button>
            <button type="button" className="btn" onClick={() => discard(step.take.id)} disabled={busy}>
              Discard
            </button>
          </div>
        </form>
      </div>
    );
  }

  if (step.name === "review") {
    const take = step.take;
    const needsApproval = profile !== null && take.amountUsd > profile.autonomyThresholdUsd && !take.condition;
    return (
      <div className={s.wrap}>
        <div className={s.reviewHead}>
          <Step n={2} label="Review the plan" />
          <h1>{take.text}</h1>
          <p className={s.meta}>
            {formatUsd(take.amountUsd)} · {take.legs.length} position{take.legs.length === 1 ? "" : "s"}
            {take.thesis ? ` · ${take.thesis.horizonDays} days` : ""} · {take.network}
          </p>
        </div>
        <ProposalReview
          take={take}
          footer={
            <Card>
              <div className={s.confirm}>
                <ErrorBanner error={error} />
                {needsApproval && profile && <Notice tone="warn">Above your {formatUsd(profile.autonomyThresholdUsd, 0)} limit: it waits for your approval before buying.</Notice>}
                {take.condition && <Notice>Buys only when {take.condition.pair} {take.condition.op === "<" ? "falls below" : "rises above"} {take.condition.level}.</Notice>}
                <div className={s.actions}>
                  <button className={`btn primary big ${s.grow}`} disabled={busy} onClick={() => void run(() => api.confirm(take.id))}>
                    {busy ? "Working…" : "Confirm"}
                  </button>
                  <button className="btn big" disabled={busy} onClick={() => discard(take.id)}>
                    Discard
                  </button>
                </div>
              </div>
            </Card>
          }
        />
      </div>
    );
  }

  const dialInfo = dial !== undefined ? RISK_DIAL[dial] : undefined;

  return (
    <form onSubmit={submit} className={`${s.wrap} ${s.narrow}`}>
      <div>
        <Step n={1} label="Write" />
        <h1 className={s.title}>What&apos;s your hunch?</h1>
        <p className={s.lede}>Plain words. You see the plan before anything is bought.</p>
      </div>

      <div>
        <ErrorBanner error={error} />
        <div className={s.box}>
          <textarea
            ref={box}
            className={s.text}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
            }}
            rows={3}
            minLength={3}
            maxLength={MAX}
            required
            placeholder={EXAMPLES[0]}
            aria-label="Your hunch"
            autoFocus={!initialText}
          />
          <div className={s.boxFoot}>
            <span className={s.counter}>{text.length > MAX * 0.8 ? `${text.length}/${MAX}` : ""}</span>
            <label className={s.amount}>
              <span aria-hidden>$</span>
              <input type="number" inputMode="decimal" min="0.01" step="any" value={amount} onChange={(e) => setAmount(e.target.value)} required aria-label="Amount in USD" />
            </label>
            <button className="btn primary" disabled={busy || text.trim().length < 3}>
              {busy ? "Building…" : "Build plan"}
            </button>
          </div>
        </div>
        <div className={s.examples}>
          <span>Try</span>
          {EXAMPLES.slice(1).map((ex) => (
            <button
              key={ex}
              type="button"
              onClick={() => {
                setText(ex);
                box.current?.focus();
              }}
            >
              {ex}
            </button>
          ))}
        </div>
      </div>

      <details className={s.more}>
        <summary>More options</summary>
        <div className={s.moreBody}>
          <div>
            <span className={s.optLabel}>What it may use</span>
            <div className={s.segments} role="radiogroup" aria-label="Risk dial">
              <button type="button" role="radio" aria-checked={dial === undefined} className={dial === undefined ? s.on : undefined} onClick={() => setDial(undefined)}>
                Default
              </button>
              {RISK_DIAL.map((d) => (
                <button key={d.value} type="button" role="radio" aria-checked={dial === d.value} className={dial === d.value ? s.on : undefined} onClick={() => setDial(d.value)}>
                  {d.name}
                </button>
              ))}
            </div>
            <p className={s.optNote}>{dialInfo ? dialInfo.allows : `Your profile setting${profile ? `: ${RISK_DIAL[profile.riskDial]?.name ?? profile.riskDial}` : ""}.`}</p>
          </div>
          <div>
            <span className={s.optLabel}>Wait for a price</span>
            <label className={s.sentence}>
              <input type="checkbox" checked={useCondition} onChange={(e) => setUseCondition(e.target.checked)} />
              <span>Only buy when</span>
              <input type="text" aria-label="price pair" value={pair} onChange={(e) => setPair(e.target.value)} disabled={!useCondition} pattern="[A-Za-z0-9._-]+/[A-Za-z0-9._-]+" title="e.g. HBAR/USD" required={useCondition} />
              <select aria-label="operator" value={op} onChange={(e) => setOp(e.target.value as "<" | ">")} disabled={!useCondition}>
                <option value="<">falls below</option>
                <option value=">">rises above</option>
              </select>
              <input type="number" aria-label="trigger price" min="0" step="any" value={level} onChange={(e) => setLevel(e.target.value)} placeholder="0.05" disabled={!useCondition} required={useCondition} />
            </label>
          </div>
        </div>
      </details>

      {profile && <p className={s.note}>Over {formatUsd(profile.autonomyThresholdUsd, 0)} needs your approval before it buys.</p>}
    </form>
  );
}

const HEADLINE: Record<string, string> = { executed: "Hunch placed", armed: "Waiting for the price", awaiting_approval: "Needs your approval", exited: "Closed" };

function Done({ outcome, onAgain }: { outcome: TakeOutcome; onAgain: () => void }) {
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
  rows.push([`${take.killConditions.length} sell rules`, current.kind === "executed" ? "watching" : "ready"]);

  return (
    <div className={`${s.wrap} ${s.narrow}`}>
      <Step n={3} label="Done" />
      <div className={s.doneCard}>
        <div className={s.doneTop}>
          <span className="label">Hunch #{shortId(take.id)}</span>
          <StatusBadge status={take.displayStatus} />
        </div>
        <h1>{HEADLINE[current.kind] ?? "Saved"}</h1>
        <p className={s.doneQuote}>{take.text}</p>
        <ul className={s.log}>
          {rows.map(([a, b], i) => (
            <li key={i}>
              <span>{a}</span>
              <span>{b}</span>
            </li>
          ))}
        </ul>
        {current.kind === "executed" && current.report.dryRun && <p className="hint">Dry-run: nothing was sent to the network.</p>}
        {current.kind === "awaiting_approval" && (
          <div className="stack" style={{ marginTop: 16 }}>
            <ErrorBanner error={error} />
            <div className="row wrap">
              <button className="btn primary" disabled={busy} onClick={() => void approve()}>
                {busy ? "Approving…" : "Approve"}
              </button>
              <span className="muted small">Wallet signing is not wired yet.</span>
            </div>
          </div>
        )}
        <div className={s.actions}>
          <Link className="btn primary" href={`/takes/${take.id}`}>
            Open hunch
          </Link>
          <button className="btn" onClick={onAgain}>
            New hunch
          </button>
        </div>
      </div>
    </div>
  );
}
