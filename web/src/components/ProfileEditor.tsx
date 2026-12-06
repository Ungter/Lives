"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api, type Caps, type Profile, type ProfileUpdate } from "@/lib/api";
import { RISK_DIAL } from "@/lib/format";
import s from "./profile.module.css";
import { Card, ErrorBanner, Notice, Spinner } from "./ui";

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

/** Number input that keeps what the user typed and only commits finite numbers. */
function Num({ label, hint, value, onChange, unit = "usd", min = 0, max, disabled }: { label: string; hint?: string; value: number; onChange: (n: number) => void; unit?: Unit; min?: number; max?: number; disabled?: boolean }) {
  // seeded once; the form is remounted (key = profile version) after a save
  const [text, setText] = useState(String(Number(toShown(value, unit).toFixed(4))));
  return (
    <label className={s.field}>
      <span>{label}</span>
      <span className={s.input}>
        {unit === "usd" && <i>$</i>}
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
        />
        {unit !== "usd" && <i>{SUFFIX[unit]}</i>}
      </span>
      {hint && <small>{hint}</small>}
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
  const [profile, setProfile] = useState<Profile | null>(null);
  const [form, setForm] = useState<ProfileUpdate | null>(null);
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
    <form key={`${profile.version}-${rev}`} onSubmit={submit} className={s.page}>
      <div className={s.head}>
        <div>
          <h1>Profile</h1>
          <p>The limits the agent works inside. New hunches use them.</p>
        </div>
        <span className={s.who}>
          {profile.userId} · version {profile.version}
        </span>
      </div>
      <ErrorBanner error={error} />
      {saved && <Notice tone="good">Saved.</Notice>}

      <Card title="Acting alone">
        <span className={s.group}>What it may use</span>
        <div className={s.segments} role="radiogroup" aria-label="Default risk dial">
          {RISK_DIAL.map((d) => (
            <button key={d.value} type="button" role="radio" aria-checked={form.riskDial === d.value} className={form.riskDial === d.value ? s.on : undefined} onClick={() => set("riskDial", d.value)}>
              {d.name}
            </button>
          ))}
        </div>
        <p className={s.dialNote}>{RISK_DIAL[form.riskDial]?.allows}</p>
        <div className={s.fields}>
          <Num label="Approval above" hint="Bigger hunches wait for you. Smaller ones run on their own." value={form.autonomyThresholdUsd} onChange={(n) => set("autonomyThresholdUsd", n)} />
          <Num label="Max leverage" hint={form.riskDial === 3 ? "Cap on borrowing, as a multiple." : "Only used with Borrowing."} value={form.maxLeverage} unit="times" min={1} max={10} disabled={form.riskDial !== 3} onChange={(n) => set("maxLeverage", n)} />
        </div>
      </Card>

      <Card title="When it sells">
        <div className={s.preview} style={{ ["--exit" as string]: `${form.tauExit * 100}%`, ["--trim" as string]: `${form.tauTrim * 100}%` }}>
          <div className={s.meter} role="img" aria-label={`Sells below ${Math.round(form.tauExit * 100)}% conviction, trims below ${Math.round(form.tauTrim * 100)}%`}>
            <span className={s.mark} style={{ left: `${form.tauExit * 100}%` }} data-label={`sell ${Math.round(form.tauExit * 100)}%`} />
            <span className={s.mark} style={{ left: `${form.tauTrim * 100}%` }} data-label={`trim ${Math.round(form.tauTrim * 100)}%`} />
          </div>
          <div className={s.scale} style={{ marginTop: 30 }}>
            <span>0% conviction</span>
            <span>100%</span>
          </div>
        </div>
        <div className={s.fields}>
          <Num label="Trim below" hint="Conviction where it sells part." unit="fraction" value={form.tauTrim} max={100} onChange={(n) => set("tauTrim", n)} />
          <Num label="Sell all below" hint="Conviction where it sells everything." unit="fraction" value={form.tauExit} max={100} onChange={(n) => set("tauExit", n)} />
          <Num label="Trim size" hint="Share sold at each trim." unit="pct" value={form.trimPct} max={100} onChange={(n) => set("trimPct", n)} />
          <Num label="Loss limit" hint="Default sell rule when a basket drops this much." unit="bps" value={form.maxDrawdownBps} min={0.01} max={100} onChange={(n) => set("maxDrawdownBps", n)} />
        </div>
        {!thresholdsOk && (
          <div className="banner banner-error" style={{ marginTop: 14 }}>
            &quot;Sell all below&quot; must be lower than &quot;Trim below&quot;.
          </div>
        )}
      </Card>

      <Card title="Limits">
        {CAP_GROUPS.map((g) => (
          <div key={g.title} className={s.block}>
            <p className={s.group}>{g.title}</p>
            <div className={s.fields}>
              {g.fields.map((f) => (
                <Num key={f.key} label={f.label} hint={f.hint} unit={f.unit} value={form.caps[f.key]} onChange={(n) => setCap(f.key, n)} />
              ))}
            </div>
          </div>
        ))}
      </Card>

      <Card title="Venues and assets">
        <p className={s.group}>Preferred venues</p>
        <div className={s.venues}>
          {VENUES.map((v) => {
            const on = form.preferredVenues.includes(v);
            return (
              <button key={v} type="button" className={s.venue} aria-pressed={on} onClick={() => set("preferredVenues", on ? form.preferredVenues.filter((x) => x !== v) : [...form.preferredVenues, v])}>
                {v.replace(/_/g, " ")}
              </button>
            );
          })}
        </div>
        <p className={s.group}>Never buy</p>
        <label className={s.field}>
          <span className={s.input}>
            <input
              value={banned}
              onChange={(e) => {
                setSaved(false);
                setDirty(true);
                setBanned(e.target.value);
              }}
              placeholder="e.g. SAUCE, HBARX"
              aria-label="Banned assets"
            />
          </span>
          <small>Tickers, separated by commas.</small>
        </label>
      </Card>

      <p className={s.note}>Changing hard limits will need a wallet signature from the owner. Signing is not wired yet.</p>

      {(dirty || busy) && (
        <div className={s.bar}>
          <span>{thresholdsOk ? "Unsaved changes" : "Fix the sell rules to save"}</span>
          <div className={s.barActions}>
            <button type="button" className="btn" disabled={busy} onClick={() => {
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
        </div>
      )}
    </form>
  );
}
