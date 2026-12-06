"use client";
// The morph's controls: the owner adjusts the position from the panel. Every control posts to the API, which maps it onto the take
// service / executor (policy applies; dry run unless the API runs with LIVE_TX=1) and answers with the updated morph.
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import type { CheckIntervalAction, ExitAction, LiveData, MorphAction, RegenerateAction, TrimAction } from "@/lib/morph";
import { duration } from "./format";
import s from "./morph.module.css";

export type RunAction = (action: MorphAction, input: { value?: number; confirm?: boolean }) => Promise<void>;

interface ControlProps<A extends MorphAction> {
  action: A;
  live: LiveData;
  busy: boolean;
  run: RunAction;
}

function Disabled({ reason }: { reason?: string }) {
  return reason ? <p className={s.disabledReason}>{reason}</p> : null;
}

function TrimControl({ action, live, busy, run }: ControlProps<TrimAction>) {
  const [value, setValue] = useState(action.input.default);
  const state = live.actions[action.id];
  const enabled = state?.enabled ?? false;
  const usd = live.valueUsd ?? live.amountUsd;
  return (
    <div className={s.control}>
      <div className={s.controlHead}>
        <span className={s.controlLabel}>{action.label}</span>
        <span className={s.controlValue}>
          {value}% · ~${((usd * value) / 100).toFixed(2)}
        </span>
      </div>
      <input
        className={s.slider}
        type="range"
        min={action.input.min}
        max={action.input.max}
        step={action.input.step}
        value={value}
        disabled={!enabled || busy}
        onChange={(e) => setValue(Number(e.target.value))}
        aria-label={`${action.label} percent`}
      />
      {action.hint ? <p className={s.controlHint}>{action.hint}</p> : null}
      <div className={s.btnRow}>
        <button type="button" className={s.btn} disabled={!enabled || busy} onClick={() => run(action, { value })}>
          {live.dryRun ? `Simulate ${value}% trim` : `Trim ${value}%`}
        </button>
      </div>
      {!enabled ? <Disabled reason={state?.reason} /> : null}
    </div>
  );
}

function IntervalControl({ action, live, busy, run }: ControlProps<CheckIntervalAction>) {
  const state = live.actions[action.id];
  const enabled = state?.enabled ?? false;
  return (
    <div className={s.control}>
      <div className={s.controlHead}>
        <span className={s.controlLabel}>{action.label}</span>
        <span className={s.controlValue}>{duration(live.checkIntervalSec)}</span>
      </div>
      <div className={s.segments} role="group" aria-label={action.label}>
        {action.options.map((sec) => (
          <button
            key={sec}
            type="button"
            className={s.segment}
            aria-pressed={sec === live.checkIntervalSec}
            disabled={!enabled || busy || sec === live.checkIntervalSec}
            onClick={() => run(action, { value: sec })}
          >
            {duration(sec)}
          </button>
        ))}
      </div>
      {action.hint ? <p className={s.controlHint}>{action.hint}</p> : null}
      {!enabled ? <Disabled reason={state?.reason} /> : null}
    </div>
  );
}

function ExitControl({ action, live, busy, run }: ControlProps<ExitAction>) {
  const [arming, setArming] = useState(false);
  const state = live.actions[action.id];
  const enabled = state?.enabled ?? false;
  return (
    <div className={s.control}>
      <div className={s.controlHead}>
        <span className={s.controlLabel}>{action.label}</span>
      </div>
      {action.hint ? <p className={s.controlHint}>{action.hint}</p> : null}
      <AnimatePresence mode="wait" initial={false}>
        {arming ? (
          <motion.div key="confirm" className={s.section} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}>
            <p className={s.controlHint}>{action.confirm}{live.dryRun ? " (dry run: nothing is sent)" : ""}</p>
            <div className={s.btnRow}>
              <button
                type="button"
                className={`${s.btn} ${s.btnDanger}`}
                disabled={busy}
                onClick={async () => {
                  await run(action, { confirm: true });
                  setArming(false);
                }}
              >
                Yes, exit
              </button>
              <button type="button" className={`${s.btn} ${s.btnGhost}`} disabled={busy} onClick={() => setArming(false)}>
                Keep it
              </button>
            </div>
          </motion.div>
        ) : (
          <motion.div key="arm" className={s.btnRow} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            <button type="button" className={`${s.btn} ${s.btnDanger}`} disabled={!enabled || busy} onClick={() => setArming(true)}>
              {action.label}
            </button>
          </motion.div>
        )}
      </AnimatePresence>
      {!enabled ? <Disabled reason={state?.reason} /> : null}
    </div>
  );
}

function RegenerateControl({ action, live, busy, run }: ControlProps<RegenerateAction>) {
  const enabled = live.actions[action.id]?.enabled ?? true;
  return (
    <div className={s.control}>
      <div className={s.controlHead}>
        <span className={s.controlLabel}>{action.label}</span>
      </div>
      <p className={s.controlHint}>{action.hint ?? "Ask the agent to lay this panel out again from the take as it is now."}</p>
      <div className={s.btnRow}>
        <button type="button" className={`${s.btn} ${s.btnGhost}`} disabled={!enabled || busy} onClick={() => run(action, {})}>
          {busy ? "Working…" : action.label}
        </button>
      </div>
    </div>
  );
}

export function Actions({ actions, live, busy, run }: { actions: MorphAction[]; live: LiveData; busy: boolean; run: RunAction }) {
  if (actions.length === 0) return null;
  return (
    <div className={s.actions}>
      {actions.map((action) => {
        switch (action.kind) {
          case "trim":
            return <TrimControl key={action.id} action={action} live={live} busy={busy} run={run} />;
          case "setCheckInterval":
            return <IntervalControl key={action.id} action={action} live={live} busy={busy} run={run} />;
          case "exit":
            return <ExitControl key={action.id} action={action} live={live} busy={busy} run={run} />;
          case "regenerate":
            return <RegenerateControl key={action.id} action={action} live={live} busy={busy} run={run} />;
        }
      })}
    </div>
  );
}
