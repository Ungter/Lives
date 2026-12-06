"use client";
// How often a take's exit rules check themselves on-chain: presets, a custom value, and what that costs per day.

import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { useId, useState } from "react";
import { DigitSwap } from "@/components/motion/digit-swap";
import { CHECK_INTERVAL_MAX_SEC, CHECK_INTERVAL_MIN_SEC, type Meta } from "@/lib/api";
import {
  CHECK_PRESETS,
  CHECK_UNITS,
  checkCost,
  formatChecksPerDay,
  formatHbar,
  formatInterval,
  intervalInRange,
  splitInterval,
  unitSeconds,
  type CheckUnit,
} from "@/lib/checks";
import { SPRING_LAYOUT } from "@/lib/ease";
import { cn } from "@/lib/utils";

export interface CheckIntervalPickerProps {
  /** Seconds between checks. */
  value: number;
  onChange: (sec: number) => void;
  /** GET /meta `checks` (HBAR per check, USD per HBAR); undefined = not loaded or not priced (2.6 ℏ estimate). */
  checks?: Meta["checks"];
  /** The profile's interval, marked on its preset. */
  profileDefault?: number;
  disabled?: boolean;
  className?: string;
}

const chip =
  "relative inline-flex h-9 min-w-[3.25rem] items-center justify-center border border-line-2 px-3 font-mono text-[11.5px] font-medium uppercase tracking-[0.06em] text-ink-2 outline-none transition-colors hover:border-ink hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink disabled:pointer-events-none disabled:opacity-45";

export function CheckIntervalPicker({ value, onChange, checks, profileDefault, disabled, className }: CheckIntervalPickerProps) {
  const uid = useId();
  const reduce = useReducedMotion() ?? false;
  const isPreset = CHECK_PRESETS.some((p) => p.sec === value);
  const [custom, setCustom] = useState(!isPreset);
  const seed = splitInterval(value);
  const [amount, setAmount] = useState(String(seed.amount));
  const [unit, setUnit] = useState<CheckUnit>(seed.unit);
  const typed = Number(amount) * unitSeconds(unit);
  const typedOk = amount.trim() !== "" && intervalInRange(typed);
  const cost = checkCost(value, checks);

  function commit(nextAmount: string, nextUnit: CheckUnit) {
    setAmount(nextAmount);
    setUnit(nextUnit);
    const sec = Math.round(Number(nextAmount) * unitSeconds(nextUnit));
    if (nextAmount.trim() !== "" && intervalInRange(sec)) onChange(sec);
  }

  const selectedKey = custom ? "custom" : isPreset ? String(value) : "custom";

  return (
    <div className={cn("min-w-0", className)}>
      <LayoutGroup id={uid}>
        <div role="radiogroup" aria-label="Check interval" className="flex flex-wrap gap-1.5">
          {CHECK_PRESETS.map((p) => {
            const on = selectedKey === String(p.sec);
            return (
              <button
                key={p.sec}
                type="button"
                role="radio"
                aria-checked={on}
                disabled={disabled}
                title={profileDefault === p.sec ? "Your profile default" : undefined}
                onClick={() => {
                  setCustom(false);
                  const s = splitInterval(p.sec);
                  setAmount(String(s.amount));
                  setUnit(s.unit);
                  onChange(p.sec);
                }}
                className={cn(chip, on && "border-ink text-paper hover:text-paper")}
              >
                {on && <motion.span layoutId="check-pill" className="absolute inset-0 bg-ink" transition={reduce ? { duration: 0 } : SPRING_LAYOUT} />}
                <span className="relative">{p.label}</span>
                {profileDefault === p.sec && <span aria-hidden className={cn("relative ml-1.5 size-1.5 rounded-full", on ? "bg-brand" : "bg-muted-foreground/60")} />}
              </button>
            );
          })}
          <button
            type="button"
            role="radio"
            aria-checked={selectedKey === "custom"}
            disabled={disabled}
            onClick={() => setCustom(true)}
            className={cn(chip, selectedKey === "custom" && "border-ink text-paper hover:text-paper")}
          >
            {selectedKey === "custom" && <motion.span layoutId="check-pill" className="absolute inset-0 bg-ink" transition={reduce ? { duration: 0 } : SPRING_LAYOUT} />}
            <span className="relative">Custom</span>
          </button>
        </div>
      </LayoutGroup>

      {selectedKey === "custom" && (
        <motion.div
          initial={reduce ? false : { opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          className="mt-2 flex flex-wrap items-center gap-2 text-sm text-ink-2"
        >
          <span>Every</span>
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step="any"
            value={amount}
            disabled={disabled}
            aria-label="Check every (amount)"
            aria-invalid={!typedOk}
            onChange={(e) => commit(e.target.value, unit)}
            className={cn(
              "h-9 w-24 border bg-panel px-2.5 font-mono text-sm text-ink outline-none focus:border-brand",
              typedOk ? "border-line-2" : "border-bad",
            )}
          />
          <select
            value={unit}
            disabled={disabled}
            aria-label="Check every (unit)"
            onChange={(e) => commit(amount, e.target.value as CheckUnit)}
            className="h-9 border border-line-2 bg-panel px-2 text-sm text-ink outline-none focus:border-brand"
          >
            {CHECK_UNITS.map((u) => (
              <option key={u.key} value={u.key}>
                {u.label}
              </option>
            ))}
          </select>
          {!typedOk && (
            <span className="text-xs text-bad">
              Between {formatInterval(CHECK_INTERVAL_MIN_SEC)} and {formatInterval(CHECK_INTERVAL_MAX_SEC)}.
            </span>
          )}
        </motion.div>
      )}

      <p className="m-0 mt-2.5 flex flex-wrap items-baseline gap-x-1.5 text-[13px] leading-5 text-muted-foreground">
        <span>Every {formatInterval(value)} ·</span>
        <DigitSwap value={formatChecksPerDay(cost.checksPerDay)} className="font-mono text-ink" />
        <span>checks a day ≈</span>
        <DigitSwap value={formatHbar(cost.hbarPerDay)} className="font-mono font-medium text-ink" />
        <span className="text-ink">ℏ/day</span>
        {cost.usdPerDay !== undefined && (
          <span>
            (≈ <DigitSwap value={cost.usdPerDay.toFixed(2)} className="font-mono" /> USD)
          </span>
        )}
        <span className="basis-full text-xs text-muted-foreground/80">
          {formatHbar(cost.hbarPerCheck)} ℏ per check{cost.estimated ? " (estimate)" : " at today's gas price"}. Paid from the take&apos;s rule reserve.
        </span>
      </p>
    </div>
  );
}
