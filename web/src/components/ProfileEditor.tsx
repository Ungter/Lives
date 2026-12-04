"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api, type Caps, type Profile, type ProfileUpdate } from "@/lib/api";
import { RISK_DIAL } from "@/lib/format";
import { Card, ErrorBanner, Notice, Spinner } from "./ui";

const VENUES = ["saucerswap_v1", "saucerswap_v2", "stader", "sodax", "bonzo", "polymarket", "hliquity"] as const;

const CAP_FIELDS: { key: keyof Caps; label: string; hint: string; step: string }[] = [
  { key: "perTxUsd", label: "Per transaction (USD)", hint: "Largest single move the agent may make.", step: "any" },
  { key: "perDayUsd", label: "Per day (USD)", hint: "Total spend across all takes per day.", step: "any" },
  { key: "perTakeUsd", label: "Per take (USD)", hint: "Largest notional of one take.", step: "any" },
  { key: "maxSlippageBps", label: "Max slippage (bps)", hint: "100 bps = 1%.", step: "1" },
  { key: "maxPriceImpactBps", label: "Max price impact (bps)", hint: "Legs above this are rejected.", step: "1" },
  { key: "maxLegWeight", label: "Max weight per leg", hint: "Fraction of the take, 0 to 1.", step: "0.05" },
  { key: "maxVenueWeight", label: "Max weight per venue", hint: "Fraction of the take, 0 to 1.", step: "0.05" },
  { key: "reserveHbar", label: "HBAR reserve", hint: "Held back for gas and scheduling.", step: "any" },
  { key: "dataPerRequestUsd", label: "Data per request (USD)", hint: "x402 data purchases.", step: "any" },
  { key: "dataPerTakeUsd", label: "Data per take (USD)", hint: "x402 data purchases.", step: "any" },
  { key: "dataPerDayUsd", label: "Data per day (USD)", hint: "x402 data purchases.", step: "any" },
];

/** Number input that keeps what the user typed and only commits finite numbers. */
function NumberField({ label, hint, value, onChange, step = "any", min = 0, max }: { label: string; hint?: string; value: number; onChange: (n: number) => void; step?: string; min?: number; max?: number }) {
  // Seeded once; the form is remounted (key = profile version) after a save.
  const [text, setText] = useState(String(value));
  return (
    <label className="field">
      <span>{label}</span>
      <input
        type="number"
        inputMode="decimal"
        value={text}
        step={step}
        min={min}
        max={max}
        onChange={(e) => {
          setText(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value.trim() !== "" && Number.isFinite(n)) onChange(n);
        }}
      />
      {hint && <small className="muted">{hint}</small>}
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

  function load(p: Profile) {
    setProfile(p);
    setForm(toUpdate(p));
    setBanned(p.bannedAssets.join(", "));
  }

  useEffect(() => {
    api.getProfile().then(load).catch(setError);
  }, []);

  if (!form || !profile) return error ? <ErrorBanner error={error} /> : <Spinner label="Loading profile…" />;

  const set = <K extends keyof ProfileUpdate>(key: K, value: ProfileUpdate[K]) => {
    setSaved(false);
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
      const bannedAssets = banned.split(/[\s,]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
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
    <form key={profile.version} onSubmit={submit} className="stack narrow">
      <div className="row between wrap">
        <h1>Profile and limits</h1>
        <span className="muted small">
          user <code>{profile.userId}</code> · version {profile.version}
        </span>
      </div>
      <ErrorBanner error={error} />
      {saved && <Notice tone="good">Saved. New takes use these limits.</Notice>}

      <Card title="Risk and autonomy">
        <label className="field">
          <span>Default risk dial</span>
          <select value={form.riskDial} onChange={(e) => set("riskDial", Number(e.target.value))}>
            {RISK_DIAL.map((d) => (
              <option key={d.value} value={d.value}>
                {d.value} · {d.name}: {d.allows}
              </option>
            ))}
          </select>
        </label>
        <div className="grid-2">
          <NumberField label="Autonomy threshold (USD)" hint="Takes above this need your approval; below it the agent acts alone." value={form.autonomyThresholdUsd} onChange={(n) => set("autonomyThresholdUsd", n)} />
          <NumberField label="Max leverage" hint="Only used at risk dial 3." value={form.maxLeverage} min={1} max={10} onChange={(n) => set("maxLeverage", n)} />
          <NumberField label="Default max drawdown (bps)" hint="Kill condition when a take has none. 2000 = 20%." value={form.maxDrawdownBps} step="1" min={1} max={10000} onChange={(n) => set("maxDrawdownBps", n)} />
        </div>
      </Card>

      <Card title="Conviction thresholds" aside={<span className="muted small">PROPOSAL 6.10</span>}>
        <div className="grid-3">
          <NumberField label="τ trim" hint="Below this the agent trims." value={form.tauTrim} step="0.05" min={0} max={1} onChange={(n) => set("tauTrim", n)} />
          <NumberField label="τ exit" hint="Below this it exits fully." value={form.tauExit} step="0.05" min={0} max={1} onChange={(n) => set("tauExit", n)} />
          <NumberField label="Trim size (%)" hint="Share of the position sold per trim." value={form.trimPct} step="1" min={0} max={100} onChange={(n) => set("trimPct", n)} />
        </div>
        {!thresholdsOk && <div className="banner banner-error">τ exit must be below τ trim.</div>}
      </Card>

      <Card title="Assets and venues">
        <label className="field">
          <span>Banned assets</span>
          <input value={banned} onChange={(e) => (setSaved(false), setBanned(e.target.value))} placeholder="e.g. SAUCE, HBARX" />
          <small className="muted">Comma separated catalog keys the agent must never touch.</small>
        </label>
        <fieldset className="field">
          <legend>Preferred venues</legend>
          <div className="row wrap">
            {VENUES.map((v) => (
              <label key={v} className="check-row chip-check">
                <input
                  type="checkbox"
                  checked={form.preferredVenues.includes(v)}
                  onChange={(e) => set("preferredVenues", e.target.checked ? [...form.preferredVenues, v] : form.preferredVenues.filter((x) => x !== v))}
                />
                <span>{v}</span>
              </label>
            ))}
          </div>
        </fieldset>
      </Card>

      <Card title="Spending caps">
        <div className="grid-2">
          {CAP_FIELDS.map((f) => (
            <NumberField key={f.key} label={f.label} hint={f.hint} step={f.step} value={form.caps[f.key]} onChange={(n) => setCap(f.key, n)} />
          ))}
        </div>
      </Card>

      <Notice>
        Changes to hard limits will require an owner signature (HashPack). Signing is not wired in development mode; the API enforces it once it is.
      </Notice>
      <div>
        <button className="btn primary big" disabled={busy || !thresholdsOk}>
          {busy ? "Saving…" : "Save profile"}
        </button>
      </div>
    </form>
  );
}
