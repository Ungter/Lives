import { formatPct } from "@/lib/format";

const CX = 120;
const CY = 120;
const R = 92;

/** Point on the gauge arc: value 0 is the left end, 1 the right end of the upper semicircle. */
function polar(value: number, radius = R) {
  const angle = Math.PI * (1 - Math.min(1, Math.max(0, value)));
  return { x: CX + radius * Math.cos(angle), y: CY - radius * Math.sin(angle) };
}

function arc(from: number, to: number, radius = R): string {
  const a = polar(from, radius);
  const b = polar(to, radius);
  return `M ${a.x.toFixed(2)} ${a.y.toFixed(2)} A ${radius} ${radius} 0 0 1 ${b.x.toFixed(2)} ${b.y.toFixed(2)}`;
}

/** Conviction gauge with the profile's tauExit / tauTrim marks (below tauTrim the agent trims, below tauExit it exits). */
export function ConvictionGauge({ value, tauTrim, tauExit, history }: { value: number; tauTrim: number; tauExit: number; history: { value: number }[] }) {
  const v = Math.min(1, Math.max(0, value));
  const zone = v < tauExit ? "exit" : v < tauTrim ? "trim" : "hold";
  const needle = polar(v, R - 14);
  const marks = [
    { key: "exit", value: tauExit, label: "τ exit" },
    { key: "trim", value: tauTrim, label: "τ trim" },
  ];
  const spark = history.slice(-40);

  return (
    <div className="gauge">
      <svg viewBox="0 0 240 150" role="img" aria-label={`Conviction ${formatPct(v)}; trim below ${formatPct(tauTrim)}, exit below ${formatPct(tauExit)}`}>
        <path d={arc(0, 1)} className="g-track" />
        <path d={arc(0, tauExit)} className="g-zone exit" />
        <path d={arc(tauExit, tauTrim)} className="g-zone trim" />
        <path d={arc(tauTrim, 1)} className="g-zone hold" />
        {marks.map((m) => {
          const a = polar(m.value, R - 12);
          const b = polar(m.value, R + 10);
          const l = polar(m.value, R + 22);
          return (
            <g key={m.key}>
              <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="g-mark" />
              <text x={l.x} y={l.y} className="g-mark-label" textAnchor="middle" dominantBaseline="middle">
                {m.label} {m.value.toFixed(2)}
              </text>
            </g>
          );
        })}
        <line x1={CX} y1={CY} x2={needle.x} y2={needle.y} className={`g-needle ${zone}`} />
        <circle cx={CX} cy={CY} r={6} className={`g-hub ${zone}`} />
        <text x={CX} y={CY + 24} textAnchor="middle" className="g-value">
          {v.toFixed(2)}
        </text>
      </svg>
      <div className={`gauge-caption ${zone}`}>{zone === "hold" ? "Holding" : zone === "trim" ? "Below τ trim: the agent trims" : "Below τ exit: the agent exits"}</div>
      {spark.length > 1 && <Sparkline values={spark.map((h) => h.value)} tauTrim={tauTrim} tauExit={tauExit} />}
    </div>
  );
}

function Sparkline({ values, tauTrim, tauExit }: { values: number[]; tauTrim: number; tauExit: number }) {
  const w = 220;
  const h = 44;
  const x = (i: number) => (i / (values.length - 1)) * w;
  const y = (v: number) => h - 2 - v * (h - 4);
  const d = values.map((v, i) => `${i === 0 ? "M" : "L"} ${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="spark" role="img" aria-label="Conviction history">
      <line x1={0} x2={w} y1={y(tauTrim)} y2={y(tauTrim)} className="spark-line trim" />
      <line x1={0} x2={w} y1={y(tauExit)} y2={y(tauExit)} className="spark-line exit" />
      <path d={d} className="spark-path" />
    </svg>
  );
}
