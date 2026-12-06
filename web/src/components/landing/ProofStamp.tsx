"use client";

import Image from "next/image";
import { motion, useAnimate, useInView, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import s from "@/app/(site)/landing.module.css";
import { AGENT_TOPIC_URL, LOG } from "./data";
import { Icon } from "./Icons";

const STAMP_W = 108;
const STAMP_H = (STAMP_W * 900) / 522;
// bottom of the rubber face, as a fraction of the stamp image height
const FACE = 0.6 * STAMP_H;

// the stamp hits each record line in turn and leaves a rainbow imprint
export function ProofStamp() {
  const reduce = useReducedMotion();
  const [scope, animate] = useAnimate<HTMLDivElement>();
  const stampRef = useRef<HTMLDivElement>(null);
  const rows = useRef<(HTMLLIElement | null)[]>([]);
  const inView = useInView(scope, { once: true, amount: 0.5 });
  const [stamped, setStamped] = useState<number>(reduce ? LOG.length : 0);

  // park the stamp above the receipt's top-right corner until the section is in view
  useEffect(() => {
    if (!stampRef.current) return;
    const w = scope.current.getBoundingClientRect().width;
    void animate(stampRef.current, { x: w - STAMP_W - 10, y: -STAMP_H + 14, rotate: 8 }, { duration: 0 });
  }, [animate, scope]);

  useEffect(() => {
    if (!inView || reduce || !stampRef.current) return;
    let cancelled = false;
    const run = async () => {
      const stamp = stampRef.current!;
      const box = scope.current.getBoundingClientRect();
      for (let i = 0; i < LOG.length && !cancelled; i++) {
        const row = rows.current[i];
        if (!row) continue;
        const r = row.getBoundingClientRect();
        const tx = box.width - STAMP_W - 40;
        const ty = r.top - box.top + r.height / 2 - FACE;
        await animate(stamp, { x: tx, y: ty - 70, rotate: -6 }, { duration: 0.32, ease: [0.4, 0, 0.2, 1] });
        await animate(stamp, { y: ty, rotate: -2 }, { duration: 0.11, ease: "easeIn" });
        setStamped(i + 1);
        void animate(scope.current, { x: [0, -5, 4, -2, 0] }, { duration: 0.22 });
        await animate(stamp, { y: ty - 60, rotate: -6 }, { duration: 0.22, ease: "easeOut", delay: 0.06 });
      }
      if (!cancelled) await animate(stamp, { x: box.width - STAMP_W - 10, y: -STAMP_H + 14, rotate: 8 }, { duration: 0.5, ease: [0.4, 0, 0.2, 1] });
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [inView, reduce, animate, scope]);

  return (
    <section id="proof" className={`${s.wrap} ${s.proof}`}>
      <svg width="0" height="0" className={s.srOnly} aria-hidden>
        <defs>
          <pattern id="rainbow-ink" patternUnits="userSpaceOnUse" width="160" height="56">
            <image href="/rainbow-ink.webp" width="160" height="107" preserveAspectRatio="xMidYMid slice" />
          </pattern>
          {/* rough edges, like real rubber-stamp ink */}
          <filter id="stamp-rough">
            <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="4" />
            <feDisplacementMap in="SourceGraphic" scale="2.5" />
          </filter>
        </defs>
      </svg>

      <div className={s.proofHead}>
        <p className={s.label}>[ Proof ]</p>
        <h2 className={s.sectionTitle}>
          Every step is <span className={s.accent}>on the record.</span>
        </h2>
        <p className={s.body}>Each decision and trade is written to Hedera. Anyone can check it.</p>
        <a href={AGENT_TOPIC_URL} target="_blank" rel="noreferrer" className={`${s.btn} ${s.btnGhost}`}>
          [ View on HashScan ] <Icon name="ext" size={16} />
        </a>
      </div>

      <div ref={scope} className={s.receipt}>
        <div className={s.receiptHead}>
          <span>Hunch #0001</span>
          <span>Recorded on Hedera</span>
        </div>
        <ol className={s.log}>
          {LOG.map((l, i) => (
            <li key={i} ref={(el) => void (rows.current[i] = el)}>
              <time>{l.at}</time>
              <span>{l.text}</span>
              <motion.svg
                className={s.rowImprint}
                viewBox="0 0 160 56"
                initial={false}
                animate={stamped > i ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 1.35 }}
                transition={{ type: "spring", stiffness: 500, damping: 20 }}
                style={{ rotate: [-7, 4, -3, 6][i] }}
                aria-hidden
              >
                <g filter="url(#stamp-rough)" fill="url(#rainbow-ink)" stroke="url(#rainbow-ink)">
                  <rect x="3" y="3" width="154" height="50" fill="none" strokeWidth="3" />
                  <text x="80" y="36" textAnchor="middle" stroke="none" fontFamily="var(--font-mono), monospace" fontSize="19" fontWeight="700" letterSpacing="3">
                    RECORDED
                  </text>
                </g>
              </motion.svg>
            </li>
          ))}
        </ol>
        <div ref={stampRef} className={s.stampTool} style={{ width: STAMP_W }}>
          <Image src="/obj-stamp.webp" alt="" width={522} height={900} sizes="110px" aria-hidden />
        </div>
      </div>
    </section>
  );
}
