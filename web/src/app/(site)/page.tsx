import Image from "next/image";
import type React from "react";
import Link from "next/link";
import { HeroForm } from "@/components/landing/HeroForm";
import { Icon, type IconName } from "@/components/landing/Icons";
import s from "./landing.module.css";

// the page shows one example take; every number below belongs to it
const EXAMPLE = {
  text: "Quantum computing stocks will have a strong Q1",
  inUsd: 50,
  nowUsd: 53.2,
  conviction: 72,
  history: [50, 52, 51, 55, 58, 57, 61, 66, 64, 68, 72],
};

const AGENT_TOPIC_URL = "https://hashscan.io/testnet/topic/0.0.11722570";
const REPO_URL = "https://github.com/Ungter/Lives";

// halftone objects that melt into the rainbow: the site's recurring motif, one per idea
// tip = where the object's drip ends, as a fraction of the image width; the drip lands on the
// step's rule and turns into the vermilion line (same move as the hero's drip becoming a section)
const STEPS = [
  { art: { src: "/obj-pen.webp", w: 867, h: 900, tip: 0.025, alt: "A fountain pen writing in rainbow ink" }, splash: false, title: "Type your take", body: "Any market opinion, in plain words." },
  { art: { src: "/obj-basket.webp", w: 621, h: 900, tip: 0.486, alt: "A wire basket melting into colour" }, splash: true, title: "The agent builds a basket", body: "Positions that gain if you are right." },
  { art: { src: "/obj-lock.webp", w: 440, h: 900, tip: 0.45, alt: "A padlock melting into colour" }, splash: true, title: "Exit rules are set first", body: "Before any money moves." },
];

// position = how far the current value has travelled toward the trigger (0 = safe end, 1 = fires).
// levels are the profile defaults: maxDrawdownBps 2000, tauTrim 0.4, tauExit 0.2 (src/shared/schemas.ts)
const RULES: { tag: string; icon: IconName; rule: string; now: string; left: string; position: number }[] = [
  { tag: "Loss", icon: "loss", rule: "Basket drops 20%", now: "now +6.4%", left: "26.4 pts to go", position: (20 - 6.4) / 40 },
  { tag: "Time", icon: "clock", rule: "March 31 passes", now: "day 2 of 118", left: "116 days to go", position: 2 / 118 },
  { tag: "Evidence", icon: "gauge", rule: "Conviction under 20%", now: "now 72%", left: "52 pts to go", position: (100 - 72) / 80 },
];

const EVIDENCE = [
  { delta: +6, text: "Quantum stocks up 4.1% this week" },
  { delta: +3, text: "New government quantum funding" },
  { delta: -4, text: "Rate-cut odds fell" },
];

const LOG = [
  { at: "Dec 5 14:02", text: "Conviction 66% to 72%" },
  { at: "Dec 3 22:41", text: "Bought IBM, $20.00" },
  { at: "Dec 3 22:41", text: "Bought Alphabet, $17.50" },
  { at: "Dec 3 22:40", text: "Plan confirmed, 3 exit rules" },
];

const pct = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;
const usd = (n: number) => `$${n.toFixed(2)}`;

export default function Landing() {
  const change = ((EXAMPLE.nowUsd - EXAMPLE.inUsd) / EXAMPLE.inUsd) * 100;
  return (
    <div className={s.page}>
      <Link href="/new" className={s.announce}>
        Built on Hedera. Type your first take <span aria-hidden>→</span>
      </Link>

      <header className={`${s.wrap} ${s.nav}`}>
        <Link href="/" className={s.brand}>
          <span className={s.brandDot} aria-hidden />
          Hunch <span className={s.brandSub}>(on Hedera)</span>
        </Link>
        <nav className={s.navLinks}>
          <a href="#how">How it works</a>
          <span aria-hidden>{"//"}</span>
          <Link href="/takes">Live takes</Link>
        </nav>
        <div className={s.navActions}>
          <a href="#proof" className={`${s.btn} ${s.btnSm} ${s.btnGhost}`}>
            [ Proof ]
          </a>
          <Link href="/new" className={`${s.btn} ${s.btnSm}`}>
            [ Open app ]
          </Link>
        </div>
      </header>

      <section className={`${s.wrap} ${s.hero}`}>
        <aside className={`${s.margin} ${s.marginRight}`} aria-hidden>
          <span>take → thesis → basket</span>
          <span>alive · trimmed · killed</span>
          <span>&gt; recorded on Hedera</span>
          <span className={s.plus}>+++++</span>
        </aside>

        <div className={s.heroCopy}>
          <h1 className={s.display}>
            <span className={s.accent}>Trade what</span>
            <br />
            <em>you believe.</em>
          </h1>
          <p className={s.lede}>Type a market opinion. An AI agent buys a basket that wins if you are right, and sells it the moment you are proven wrong.</p>
          <HeroForm />
          <dl className={s.heroStats}>
            <div>
              <dt>Example take, day 2</dt>
              <dd>{pct(change)}</dd>
            </div>
            <div>
              <dt>Conviction</dt>
              <dd>{EXAMPLE.conviction}%</dd>
            </div>
          </dl>
        </div>

        <div className={s.heroArt}>
          <Image src="/hero-hand.webp" alt="A hand holding a paper ticket that melts into colour" width={1344} height={1680} priority sizes="(max-width: 900px) 80vw, 560px" />
          {/* the ticket keeps melting: streams pour past the hero and pool above the next section */}
          <Image src="/drip-streams.webp" alt="" width={380} height={961} className={s.streams} aria-hidden unoptimized />
          <Image src="/drip-puddle.webp" alt="" width={900} height={214} className={s.puddle} aria-hidden unoptimized />
        </div>
      </section>

      <section className={s.bleed}>
        {/* the ticket's melt lands here: this liquid edge is the top of the section */}
        <div className={s.liquid} aria-hidden />
        <div className={`${s.wrap} ${s.bleedInner}`}>
          <div className={s.bleedCopy}>
            <p className={s.label}>[ Exit rules ]</p>
            <h2 className={s.h2}>
              <em>It knows when you are wrong.</em>
            </h2>
            <p className={s.body}>Every trade gets exit rules before any money moves. Price, time and loss rules live in a smart contract, so they fire even when the agent is offline.</p>
          </div>
          <ul className={s.rules}>
            {RULES.map((r) => (
              <li key={r.tag}>
                <div className={s.ruleTop}>
                  <Icon name={r.icon} size={22} />
                  <span className={s.label}>[ {r.tag} ]</span>
                </div>
                <p className={s.ruleText}>{r.rule}</p>
                <div className={s.gauge} aria-label={`${r.now}, ${r.left}`}>
                  <span className={s.gaugeFill} style={{ width: `${Math.max(r.position, 0.02) * 100}%` }} />
                  <span className={s.gaugeZone} />
                </div>
                <div className={s.ruleMeta}>
                  <span>{r.now}</span>
                  <span>{r.left}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <div className={s.strip}>
        <div className={`${s.wrap} ${s.stripInner}`}>
          <span className={s.label}>[ Runs on ]</span>
          <ul>
            <li>Hedera</li>
            <li>SaucerSwap</li>
            <li>Chainlink</li>
            <li>Pyth</li>
          </ul>
        </div>
      </div>

      <section id="how" className={`${s.wrap} ${s.section}`}>
        <p className={s.label}>[ How it works ]</p>
        <ol className={s.steps}>
          {STEPS.map((st, i) => (
            <li key={st.title} style={{ "--tip": st.art.tip, "--ar": st.art.w / st.art.h } as React.CSSProperties}>
              <div className={s.stepArt}>
                <Image src={st.art.src} alt={st.art.alt} width={st.art.w} height={st.art.h} sizes="260px" />
                {st.splash && <Image src="/drip-puddle.webp" alt="" width={900} height={214} className={s.stepSplash} aria-hidden unoptimized />}
              </div>
              <div className={s.stepHead}>
                <span className={s.stepNum}>{String(i + 1).padStart(2, "0")}</span>
              </div>
              <h3>{st.title}</h3>
              <p>{st.body}</p>
            </li>
          ))}
        </ol>
      </section>


      <section className={`${s.wrap} ${s.section} ${s.split}`}>
        <article className={s.card} aria-label="Example take">
          <header className={s.cardHead}>
            <span className={s.cardTitle}>“{EXAMPLE.text}”</span>
            <span className={s.pill}>
              <span className={s.pillDot} aria-hidden />
              Alive
            </span>
          </header>
          <dl className={s.cardStats}>
            <div>
              <dt>In</dt>
              <dd>{usd(EXAMPLE.inUsd)}</dd>
            </div>
            <div>
              <dt>Now</dt>
              <dd>{usd(EXAMPLE.nowUsd)}</dd>
            </div>
            <div>
              <dt>Conviction</dt>
              <dd>{EXAMPLE.conviction}%</dd>
            </div>
          </dl>
          <ConvictionChart values={EXAMPLE.history} />
          <ul className={s.evidence}>
            {EVIDENCE.map((e) => (
              <li key={e.text}>
                <span className={e.delta > 0 ? s.deltaUp : s.deltaDown}>
                  {e.delta > 0 ? "+" : "−"}
                  {Math.abs(e.delta)}
                </span>
                {e.text}
              </li>
            ))}
          </ul>
        </article>

        <div className={s.splitCopy}>
          <p className={s.label}>[ Evidence ]</p>
          <h2 className={s.h2}>
            <span className={s.accent}>Keeps checking</span> <em>the facts.</em>
          </h2>
          <p className={s.body}>Prices and news move a conviction score. A low score trims the position. A lower one closes it.</p>
          <div className={s.actions}>
            <Link href="/new" className={s.btn}>
              [ Open app ]
            </Link>
            <a href="#how" className={`${s.btn} ${s.btnGhost}`}>
              [ How it works ]
            </a>
          </div>
        </div>
      </section>

      <section id="proof" className={`${s.wrap} ${s.section} ${s.proof}`}>
        <div className={s.proofHead}>
          <p className={s.label}>[ Proof ]</p>
          <h2 className={s.h2}>
            <span className={s.accent}>Every step</span> <em>is on the record.</em>
          </h2>
          <p className={s.body}>Each decision and trade is written to Hedera. Anyone can check it.</p>
        </div>
        <div className={s.proofBody}>
        {/* the stamp has just hit the record: its rainbow ink is the imprint below it */}
        <div className={s.stampSpot} aria-hidden>
          <Image src="/obj-stamp.webp" alt="" width={522} height={900} className={s.stamp} sizes="140px" />
          <svg className={s.imprint} viewBox="0 0 250 84">
            <defs>
              <pattern id="rainbow-ink" patternUnits="userSpaceOnUse" width="250" height="84">
                <image href="/rainbow-ink.webp" width="250" height="167" preserveAspectRatio="xMidYMid slice" />
              </pattern>
              {/* rough edges, like real rubber-stamp ink */}
              <filter id="stamp-rough">
                <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="4" />
                <feDisplacementMap in="SourceGraphic" scale="3" />
              </filter>
            </defs>
            <g filter="url(#stamp-rough)" fill="url(#rainbow-ink)" stroke="url(#rainbow-ink)">
              <rect x="4" y="4" width="242" height="76" fill="none" strokeWidth="4" />
              <rect x="11" y="11" width="228" height="62" fill="none" strokeWidth="1.5" />
              <text x="125" y="40" textAnchor="middle" stroke="none" fontFamily="var(--font-mono), monospace" fontSize="17" fontWeight="700" letterSpacing="2.5">
                RECORDED
              </text>
              <text x="125" y="60" textAnchor="middle" stroke="none" fontFamily="var(--font-mono), monospace" fontSize="12" fontWeight="600" letterSpacing="3">
                ON HEDERA
              </text>
            </g>
          </svg>
        </div>
        <ol className={s.log}>
          {LOG.map((l, i) => (
            <li key={i}>
              <time>{l.at}</time>
              <Icon name="check" size={18} className={s.logCheck} />
              <span>{l.text}</span>
            </li>
          ))}
        </ol>
        <a href={AGENT_TOPIC_URL} target="_blank" rel="noreferrer" className={`${s.btn} ${s.btnGhost}`}>
          [ View on HashScan ] <Icon name="ext" size={16} />
        </a>
        </div>
      </section>

      <section className={`${s.wrap} ${s.cta}`}>
        <h2 className={s.ctaTitle}>
          Got a <em className={s.accent}>hunch?</em>
        </h2>
        <div className={s.ctaAction}>
          {/* the flipped coin melts straight into the button */}
          <Image src="/obj-coin.webp" alt="" width={513} height={900} className={s.coin} sizes="120px" aria-hidden />
          <Link href="/new" className={`${s.btn} ${s.btnLg}`}>
            [ Start a take ] <Icon name="arrow" size={18} />
          </Link>
        </div>
      </section>

      <footer className={`${s.wrap} ${s.footer}`}>
        <span className={s.brand}>
          <span className={s.brandDot} aria-hidden />
          Hunch <span className={s.brandSub}>(on Hedera)</span>
        </span>
        <span>Built on Hedera</span>
        <a href={REPO_URL} target="_blank" rel="noreferrer">
          GitHub
        </a>
      </footer>
    </div>
  );
}

function ConvictionChart({ values }: { values: number[] }) {
  const w = 480;
  const h = 150;
  // 10-85 band keeps the line, trim and exit levels in view without dead space
  const y = (v: number) => h - ((v - 10) / 75) * h;
  const x = (i: number) => (i / (values.length - 1)) * w;
  // step line: conviction only moves when a finding lands
  const d = values.map((v, i) => (i === 0 ? `M0 ${y(v)}` : `H${x(i)} V${y(v)}`)).join(" ");
  const last = values[values.length - 1];
  return (
    <figure className={s.chart}>
      {/* the lens drips onto the newest conviction point */}
      <Image src="/obj-glass.webp" alt="" width={841} height={900} className={s.glass} style={{ top: `calc(${(y(last) / h) * 100}% - 0.943 * var(--glass-w) * 900 / 841)` }} sizes="200px" aria-hidden />
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img" aria-label={`Conviction rose from ${values[0]}% to ${last}%`}>
        <line x1="0" x2={w} y1={y(40)} y2={y(40)} className={s.chartTrim} />
        <line x1="0" x2={w} y1={y(20)} y2={y(20)} className={s.chartExit} />
        <path d={d} className={s.chartLine} />
      </svg>
      <span className={s.chartDot} style={{ top: `${(y(last) / h) * 100}%` }} aria-hidden />
      <figcaption>
        <span style={{ top: `${(y(40) / h) * 100}%` }}>Trim below 40%</span>
        <span style={{ top: `${(y(20) / h) * 100}%` }} className={s.accent}>
          Exit below 20%
        </span>
      </figcaption>
    </figure>
  );
}
