"use client";

import { RISK_DIAL } from "@/lib/format";

/** Risk-dial override 0-3 (PROPOSAL 6.3): `undefined` keeps the dial from the profile. */
export function RiskDialPicker({ value, onChange, profileDial }: { value: number | undefined; onChange: (v: number | undefined) => void; profileDial?: number }) {
  return (
    <fieldset className="dial">
      <legend>
        Risk dial <span className="muted">override</span>
      </legend>
      <div className="dial-options">
        <label className={`dial-option ${value === undefined ? "selected" : ""}`}>
          <input type="radio" name="risk-dial" checked={value === undefined} onChange={() => onChange(undefined)} />
          <strong>Profile default</strong>
          <span className="muted">{profileDial === undefined ? "as set in your profile" : `dial ${profileDial}`}</span>
        </label>
        {RISK_DIAL.map((d) => (
          <label key={d.value} className={`dial-option ${value === d.value ? "selected" : ""}`}>
            <input type="radio" name="risk-dial" checked={value === d.value} onChange={() => onChange(d.value)} />
            <strong>
              {d.value} · {d.name}
            </strong>
            <span className="muted">{d.allows}</span>
          </label>
        ))}
      </div>
      <p className="hint">The dial caps which instruments the basket may use. Each level includes everything below it.</p>
    </fieldset>
  );
}
