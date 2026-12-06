"use client";
// /profile: the limits the agent works inside. New hunches use them.

import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from "motion/react";
import { useEffect, useState, type FormEvent } from "react";
import { api, type Caps, type Meta, type Profile, type ProfileUpdate } from "@/lib/api";
import { EASE_OUT, SPRING_LAYOUT, SPRING_PANEL } from "@/lib/ease";
import { RISK_DIAL } from "@/lib/format";
import { cn } from "@/lib/utils";
import { CheckIntervalPicker } from "./CheckInterval";
import { Panel } from "./ProposalReview";
import { ErrorBanner, Notice, Spinner } from "./ui";

const VENUES = ["saucerswap_v1", "saucerswap_v2", "stader", "sodax", "bonzo", "polymarket", "hliquity"] as const;

// stored units: usd, bps (100 = 1%), fraction (0.5 = 50%), pct (already 0-100), times, hbar; shown as $, %, × and ℏ
type Unit = "usd" | "bps" | "fraction" | "pct" | "times" | "hbar";
const SUFFIX: Record<Unit, string> = { usd: "", bps: "%", fraction: "%", pct: "%", times: "×", hbar: "ℏ" };
const CAP_GROUPS: { title: string; fields: { key: keyof Caps; label: string; hint: string; unit: Unit }[] }[] = [
  {
    title: "Spending",
    fields: [
      { key: "perTxUsd", label: "Per trade", hint: "Largest single order.", unit: "usd" },
      { key: "perTakeUsd", label: "Per hunch", hint: "Largest total for one hunch.", unit: "usd" },
      { key: "perDayUsd", label: "Per day", hint: "Across all hunches.", unit: "usd" },
    ],
  },
  {
    title: "Execution",
    fields: [
      { key: "maxSlippageBps", label: "Max slippage", hint: "Orders filling worse are cancelled.", unit: "bps" },
      { key: "maxPriceImpactBps", label: "Max price impact", hint: "Positions moving the price more are dropped.", unit: "bps" },
      { key: "reserveHbar", label: "HBAR reserve", hint: "Kept back for fees.", unit: "hbar" },
    ],
  },
  {
    title: "Basket shape",
    fields: [
      { key: "maxLegWeight", label: "Max per position", hint: "Share of one hunch in one asset.", unit: "fraction" },
      { key: "maxVenueWeight", label: "Max per venue", hint: "Share of one hunch on one venue.", unit: "fraction" },
    ],
  },
  {
    title: "Paid data (x402)",
    fields: [
      { key: "dataPerRequestUsd", label: "Per request", hint: "One news or data purchase.", unit: "usd" },
      { key: "dataPerTakeUsd", label: "Per hunch", hint: "All purchases for one hunch.", unit: "usd" },
      { key: "dataPerDayUsd", label: "Per day", hint: "All purchases per day.", unit: "usd" },
    ],
  },
];

const toShown = (v: number, u: Unit) => (u === "bps" ? v / 100 : u === "fraction" ? v * 100 : v);
const toStored = (v: number, u: Unit) => (u === "bps" ? Math.round(v * 100) : u === "fraction" ? v / 100 : v);

const label = "font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground";
const fieldsGrid = "grid gap-x-5 gap-y-4 [grid-template-columns:repeat(auto-fit,minmax(180px,1fr))]";

/** Number input that keeps what the user typed and only commits finite numbers. */
function Num({ label: name, hint, value, onChange, unit = "usd", min = 0, max, disabled }: { label: string; hint?: string; value: number; onChange: (n: number) => void; unit?: Unit; min?: number; max?: number; disabled?: boolean }) {
  // seeded once; the form is remounted (key = profile version) after a save
  const [text, setText] = useState(String(Number(toShown(value, unit).toFixed(4))));
  return (
    <label className={cn("flex min-w-0 flex-col gap-1.5", disabled && "opacity-50")}>
      <span className={label}>{name}</span>
      <span className="flex h-10 items-center border border-line-2 bg-paper px-3 font-mono text-[15px] text-ink transition-colors focus-within:border-brand">
        {unit === "usd" && <i className="mr-1 not-italic text-muted-foreground">$</i>}
        <input
          type="number"
          inputMode="decimal"
          step="any"
          value={text}
          min={min}
          max={max}
          disabled={disabled}
          onChange={(e) => {
            setText(e.target.value);
            const n = Number(e.target.value);
            if (e.target.value.trim() !== "" && Number.isFinite(n)) onChange(toStored(n, unit));
          }}
          className="w-full min-w-0 bg-transparent font-mono text-[15px] text-ink outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
        />
        {unit !== "usd" && <i className="ml-1 not-italic text-muted-foreground">{SUFFIX[unit]}</i>}
      </span>
      {hint && <small className="text-[12.5px] leading-[1.35] text-muted-foreground">{hint}</small>}
    </label>
  );
}

function toUpdate(p: Profile): ProfileUpdate {
  const { userId: _userId, version: _version, ...rest } = p;
  void _userId;
  void _version;
  return rest;
}

export function ProfileEditor() {
  const reduce = useReducedMotion() ?? false;
  const [profile, setProfile] = useState<Profile | null>(null);
  const [form, setForm] = useState<ProfileUpdate | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [banned, setBanned] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  // bumped on discard so the number fields re-seed from the saved profile
  const [rev, setRev] = useState(0);

  function load(p: Profile) {
    setProfile(p);
    setForm(toUpdate(p));
    setBanned(p.bannedAssets.join(", "));
    setDirty(false);
  }

  useEffect(() => {
    api.getProfile().then(load).catch(setError);
    api
      .meta()
      .then(setMeta)
      .catch(() => undefined);
  }, []);

  if (!form || !profile) return error ? <ErrorBanner error={error} /> : <Spinner label="Loading profile…" />;

  const set = <K extends keyof ProfileUpdate>(key: K, value: ProfileUpdate[K]) => {
    setSaved(false);
    setDirty(true);
    setForm((f) => (f ? { ...f, [key]: value } : f));
  };
  const setCap = (key: keyof Caps, value: number) => set("caps", { ...form.caps, [key]: value });
  const thresholdsOk = form.tauExit < form.tauTrim;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!form) return;
    setBusy(true);
    setError(null);
    try {
      const bannedAssets = banned
        .split(/[\s,]+/)
        .map((x) => x.trim().toUpperCase())
        .filter(Boolean);
      load(await api.putProfile({ ...form, bannedAssets }));
      setSaved(true);
    } catch (err) {
      setError(err);
      setSaved(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form key={`${profile.version}-${rev}`} onSubmit={submit} className="mx-auto flex w-full max-w-[920px] flex-col gap-5 pb-24">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <span className={label}>Settings</span>
          <h1 className="mt-1">Profile</h1>
          <p className="m-0 text-[16px] text-ink-2">The limits the agent works inside. New hunches use them.</p>
        </div>
        <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-muted-foreground">
          {profile.userId} · version {profile.version}
        </span>
      </div>
      <ErrorBanner error={error} />
      {saved && <Notice tone="good">Saved.</Notice>}

      <Panel title="Acting alone">
        <h3 className={cn(label, "m-0 mb-2")}>What it may use</h3>
        <LayoutGroup id="profile-dial">
          <div role="radiogroup" aria-label="Default risk dial" className="flex flex-wrap gap-1.5">
            {RISK_DIAL.map((d) => {
              const on = form.riskDial === d.value;
              return (
                <button
                  key={d.value}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => set("riskDial", d.value)}
                  className={cn("relative inline-flex h-9 items-center border px-3 font-mono text-[11.5px] font-medium uppercase tracking-[0.06em] transition-colors", on ? "border-ink text-paper" : "border-line-2 text-ink-2 hover:border-ink hover:text-ink")}
                >
                  {on && <motion.span layoutId="dial-pill" className="absolute inset-0 bg-ink" transition={reduce ? { duration: 0 } : SPRING_LAYOUT} />}
                  <span className="relative">{d.name}</span>
                </button>
              );
            })}
          </div>
        </LayoutGroup>
        <p className="m-0 mt-2 text-[13.5px] text-muted-foreground">{RISK_DIAL[form.riskDial]?.allows}</p>
        <div className={cn(fieldsGrid, "mt-5")}>
          <Num label="Approval above" hint="Bigger hunches wait for you. Smaller ones run on their own." value={form.autonomyThresholdUsd} onChange={(n) => set("autonomyThresholdUsd", n)} />
          <Num label="Max leverage" hint={form.riskDial === 3 ? "Cap on borrowing, as a multiple." : "Only used with Borrowing."} value={form.maxLeverage} unit="times" min={1} max={10} disabled={form.riskDial !== 3} onChange={(n) => set("maxLeverage", n)} />
        </div>
      </Panel>

      <Panel title="When it sells">
        <ConvictionMeter tauTrim={form.tauTrim} tauExit={form.tauExit} />
        <div className={cn(fieldsGrid, "mt-6")}>
          <Num label="Trim below" hint="Conviction where it sells part." unit="fraction" value={form.tauTrim} max={100} onChange={(n) => set("tauTrim", n)} />
          <Num label="Sell all below" hint="Conviction where it sells everything." unit="fraction" value={form.tauExit} max={100} onChange={(n) => set("tauExit", n)} />
          <Num label="Trim size" hint="Share sold at each trim." unit="pct" value={form.trimPct} max={100} onChange={(n) => set("trimPct", n)} />
          <Num label="Loss limit" hint="Default sell rule when a basket drops this much." unit="bps" value={form.maxDrawdownBps} min={0.01} max={100} onChange={(n) => set("maxDrawdownBps", n)} />
        </div>
        {!thresholdsOk && (
          <div className="banner banner-error mt-3.5" role="alert">
            &quot;Sell all below&quot; must be lower than &quot;Trim below&quot;.
          </div>
        )}
      </Panel>

      <Panel title="Exit-rule checks">
        <h3 className={cn(label, "m-0 mb-1")}>How often your exit rules check themselves on-chain</h3>
        <p className="m-0 mb-3 text-[13.5px] text-muted-foreground">Each take&apos;s rule contract books its own next check on Hedera. Shorter intervals react faster to a price cross and cost more HBAR. New hunches start with this; you can change it per hunch.</p>
        <CheckIntervalPicker value={form.checkIntervalSec} onChange={(sec) => set("checkIntervalSec", sec)} checks={meta?.checks} profileDefault={profile.checkIntervalSec} />
      </Panel>

      <Panel title="Limits">
        <div className="flex flex-col gap-6">
          {CAP_GROUPS.map((g) => (
            <div key={g.title}>
              <h3 className={cn(label, "m-0 mb-3 border-b border-line pb-2")}>{g.title}</h3>
              <div className={fieldsGrid}>
                {g.fields.map((f) => (
                  <Num key={f.key} label={f.label} hint={f.hint} unit={f.unit} value={form.caps[f.key]} onChange={(n) => setCap(f.key, n)} />
                ))}
              </div>
            </div>
          ))}
        </div>
      </Panel>

      <Panel title="Venues and assets">
        <h3 className={cn(label, "m-0 mb-2")}>Preferred venues</h3>
        <div className="flex flex-wrap gap-1.5">
          {VENUES.map((v) => {
            const on = form.preferredVenues.includes(v);
            return (
              <motion.button
                key={v}
                type="button"
                aria-pressed={on}
                whileTap={reduce ? undefined : { scale: 0.96 }}
                onClick={() => set("preferredVenues", on ? form.preferredVenues.filter((x) => x !== v) : [...form.preferredVenues, v])}
                className={cn(
                  "inline-flex h-9 items-center gap-1.5 border px-3 text-[13.5px] capitalize transition-colors",
                  on ? "border-brand bg-brand-soft text-ink" : "border-line-2 text-ink-2 hover:border-ink hover:text-ink",
                )}
              >
                <span aria-hidden className={cn("size-1.5 rounded-full", on ? "bg-brand" : "bg-line-2")} />
                {v.replace(/_/g, " ")}
              </motion.button>
            );
          })}
        </div>
        <h3 className={cn(label, "m-0 mb-2 mt-5")}>Never buy</h3>
        <label className="flex flex-col gap-1.5">
          <span className="flex h-10 items-center border border-line-2 bg-paper px-3 focus-within:border-brand">
            <input
              value={banned}
              onChange={(e) => {
                setSaved(false);
                setDirty(true);
                setBanned(e.target.value);
              }}
              placeholder="e.g. SAUCE, HBARX"
              aria-label="Banned assets"
              className="w-full bg-transparent font-mono text-[14px] text-ink outline-none placeholder:text-muted-foreground/60"
            />
          </span>
          <small className="text-[12.5px] text-muted-foreground">Tickers, separated by commas.</small>
        </label>
      </Panel>

      <p className="m-0 text-[13px] text-muted-foreground">Changing hard limits will need a wallet signature from the owner. Signing is not wired yet.</p>

      <AnimatePresence>
        {(dirty || busy) && (
          <motion.div
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, y: 24, transition: { duration: 0.16, ease: EASE_OUT } }}
            transition={reduce ? { duration: 0 } : SPRING_PANEL}
            className="sticky bottom-4 z-10 flex flex-wrap items-center justify-between gap-3 border border-ink bg-panel px-4 py-3 shadow-[var(--shadow)]"
          >
            <span className={cn("text-[14px]", thresholdsOk ? "text-ink" : "text-bad")}>{thresholdsOk ? "Unsaved changes" : "Fix the sell rules to save"}</span>
            <div className="flex gap-2">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => {
                  load(profile);
                  setRev((r) => r + 1);
                }}
              >
                Discard
              </button>
              <button className="btn primary" disabled={busy || !thresholdsOk}>
                {busy ? "Saving…" : "Save"}
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </form>
  );
}

/** Conviction scale with the sell and trim lines; the zones glide as the thresholds change. */
function ConvictionMeter({ tauTrim, tauExit }: { tauTrim: number; tauExit: number }) {
  const reduce = useReducedMotion() ?? false;
  const t = reduce ? { duration: 0 } : SPRING_LAYOUT;
  const exit = Math.min(1, Math.max(0, tauExit)) * 100;
  const trim = Math.min(1, Math.max(0, tauTrim)) * 100;
  return (
    <div role="img" aria-label={`Sells below ${Math.round(exit)}% conviction, trims below ${Math.round(trim)}%`}>
      <div className="relative mt-7 h-3 bg-good-bg">
        <motion.span className="absolute inset-y-0 left-0 bg-brand" animate={{ width: `${exit}%` }} transition={t} />
        <motion.span className="absolute inset-y-0 bg-warn-bg" animate={{ left: `${exit}%`, width: `${Math.max(0, trim - exit)}%` }} transition={t} />
        {[
          { at: exit, text: `sell ${Math.round(exit)}%`, cls: "text-brand" },
          { at: trim, text: `trim ${Math.round(trim)}%`, cls: "text-warn" },
        ].map((m) => (
          <motion.span key={m.cls} className="absolute -top-1.5 bottom-[-6px] w-px bg-ink" animate={{ left: `${m.at}%` }} transition={t}>
            <span className={cn("absolute bottom-full left-1/2 mb-1 -translate-x-1/2 whitespace-nowrap font-mono text-[10.5px] uppercase tracking-[0.06em]", m.cls)}>{m.text}</span>
          </motion.span>
        ))}
      </div>
      <div className="mt-2 flex justify-between font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground">
        <span>0% conviction</span>
        <span>100%</span>
      </div>
    </div>
  );
}
