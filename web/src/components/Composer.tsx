"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { api, ApiClientError, type ComposeInput, type Profile, type TakeOutcome, type TakeView, type TriggerCondition } from "@/lib/api";
import { formatUsd } from "@/lib/format";
import { ProposalReview } from "./ProposalReview";
import { RiskDialPicker } from "./RiskDialPicker";
import { Card, ErrorBanner, Notice, StatusBadge } from "./ui";

type Step =
  | { name: "form" }
  | { name: "clarify"; take: TakeView; questions: string[] }
  | { name: "review"; take: TakeView }
  | { name: "done"; outcome: TakeOutcome };

const SAMPLE = "HBAR will outperform ETH this month as ETF flows pick up";

/** initialText/initialAmount come from the landing page's hero form (?text=&amount=). */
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
    } catch (err) {
      setError(err);
      // A rejected thesis is final for this take: go back to the form.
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

  if (step.name === "done") return <Done outcome={step.outcome} onAgain={reset} />;

  if (step.name === "clarify") {
    return (
      <div className="stack narrow">
        <Card title="The agent needs one more detail">
          <p className="quote">“{step.take.text}”</p>
          <ul className="bullets">
            {step.questions.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ul>
          <ErrorBanner error={error} />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => api.clarify(step.take.id, answer.trim()));
            }}
            className="stack"
          >
            <label className="field">
              <span>Your answer</span>
              <textarea value={answer} onChange={(e) => setAnswer(e.target.value)} rows={3} maxLength={2000} required autoFocus />
            </label>
            <div className="row">
              <button className="btn primary" disabled={busy || answer.trim().length === 0}>
                {busy ? "Thinking…" : "Send answer"}
              </button>
              <button type="button" className="btn" onClick={() => api.exit(step.take.id).finally(reset)} disabled={busy}>
                Discard
              </button>
            </div>
          </form>
        </Card>
      </div>
    );
  }

  if (step.name === "review") {
    const take = step.take;
    const needsApproval = profile !== null && take.amountUsd > profile.autonomyThresholdUsd && !take.condition;
    return (
      <div className="stack">
        <h1>Review your take</h1>
        <ProposalReview
          take={take}
          footer={
            <Card>
              <ErrorBanner error={error} />
              {needsApproval && profile && (
                <Notice tone="warn">
                  {formatUsd(take.amountUsd)} is above your autonomy threshold of {formatUsd(profile.autonomyThresholdUsd)}. Confirming parks the take for owner approval before anything executes.
                </Notice>
              )}
              {take.condition && <Notice>This is a conditional take: confirming arms it, nothing is bought until the condition triggers.</Notice>}
              <div className="row">
                <button className="btn primary" disabled={busy} onClick={() => void run(() => api.confirm(take.id))}>
                  {busy ? "Working…" : take.condition ? "Confirm and arm" : "Confirm"}
                </button>
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    api
                      .exit(take.id)
                      .catch(() => undefined)
                      .finally(() => {
                        setBusy(false);
                        reset();
                      });
                  }}
                >
                  Discard
                </button>
              </div>
            </Card>
          }
        />
      </div>
    );
  }

  return (
    <div className="stack narrow">
      <div>
        <h1>What&apos;s your take?</h1>
        <p className="muted">Write it the way you would post it. The agent turns it into a thesis, kill conditions and a basket, and you confirm before anything moves.</p>
      </div>
      <form onSubmit={submit} className="stack">
        <ErrorBanner error={error} />
        <Card>
          <label className="field">
            <span>Take</span>
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} minLength={3} maxLength={2000} required placeholder={SAMPLE} />
            <button type="button" className="link-btn" onClick={() => setText(SAMPLE)}>
              Use an example
            </button>
          </label>
          <label className="field amount">
            <span>Amount (USD)</span>
            <input type="number" inputMode="decimal" min="0.01" step="any" value={amount} onChange={(e) => setAmount(e.target.value)} required />
            {profile && <small className="muted">Autonomy threshold {formatUsd(profile.autonomyThresholdUsd)}: larger takes need your approval.</small>}
          </label>
        </Card>
        <Card>
          <RiskDialPicker value={dial} onChange={setDial} profileDial={profile?.riskDial} />
        </Card>
        <Card>
          <label className="check-row">
            <input type="checkbox" checked={useCondition} onChange={(e) => setUseCondition(e.target.checked)} />
            <span>
              <strong>Only enter when a condition is met</strong> <span className="muted">(optional)</span>
            </span>
          </label>
          {useCondition && (
            <div className="row wrap condition">
              <span>If</span>
              <input aria-label="price pair" value={pair} onChange={(e) => setPair(e.target.value)} pattern="[A-Za-z0-9._-]+/[A-Za-z0-9._-]+" title="e.g. HBAR/USD" required />
              <select aria-label="operator" value={op} onChange={(e) => setOp(e.target.value as "<" | ">")}>
                <option value="<">falls below</option>
                <option value=">">rises above</option>
              </select>
              <input aria-label="trigger price" type="number" min="0" step="any" value={level} onChange={(e) => setLevel(e.target.value)} placeholder="0.05" required />
            </div>
          )}
        </Card>
        <div>
          <button className="btn primary big" disabled={busy || text.trim().length < 3}>
            {busy ? "Compiling your thesis…" : "Build proposal"}
          </button>
        </div>
      </form>
    </div>
  );
}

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

  return (
    <div className="stack narrow">
      <Card title={current.kind === "awaiting_approval" ? "Waiting for your approval" : current.kind === "armed" ? "Take armed" : "Take opened"} aside={<StatusBadge status={take.displayStatus} />}>
        <p className="quote">“{take.text}”</p>
        {current.kind === "executed" && (
          <Notice tone="good">
            {current.report.dryRun ? "Dry-run: the plan was simulated, nothing was sent to the network." : "Transactions were submitted."} {current.report.steps.length} step
            {current.report.steps.length === 1 ? "" : "s"} processed.
          </Notice>
        )}
        {current.kind === "armed" && <Notice>The take is armed and will open when its entry condition triggers.</Notice>}
        {current.kind === "awaiting_approval" && (
          <>
            <Notice tone="warn">{formatUsd(take.amountUsd)} is above your autonomy threshold, so the owner must approve it before it executes.</Notice>
            <ErrorBanner error={error} />
            <div className="row">
              <button className="btn primary" disabled={busy} onClick={() => void approve()}>
                {busy ? "Approving…" : "Approve as owner"}
              </button>
              <span className="muted small">Development mode: owner signing (HashPack) is not wired yet.</span>
            </div>
          </>
        )}
        <div className="row">
          <Link className="btn primary" href={`/takes/${take.id}`}>
            Open take
          </Link>
          <button className="btn" onClick={onAgain}>
            New take
          </button>
        </div>
      </Card>
    </div>
  );
}
