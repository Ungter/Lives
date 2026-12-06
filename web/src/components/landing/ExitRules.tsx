"use client";

import { motion, useMotionTemplate, useReducedMotion, useScroll, useTransform } from "motion/react";
import { useRef } from "react";
import s from "@/app/(site)/landing.module.css";
import { RULES } from "./data";

export function ExitRules() {
  const reduce = useReducedMotion();
  const ref = useRef<HTMLElement>(null);
  // the headline arrives stretched wide and tightens as you read down the section
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start end", "center center"] });
  const wdth = useTransform(scrollYProgress, [0, 1], reduce ? [80, 80] : [150, 62]);
  const settings = useMotionTemplate`"wdth" ${wdth}, "wght" 900`;

  return (
    <section ref={ref} className={s.bleed}>
      {/* the ticket's melt lands here: this liquid edge is the top of the section */}
      <div className={s.liquid} aria-hidden />
      <div className={`${s.wrap} ${s.bleedInner}`}>
        <p className={s.label}>[ Exit rules ]</p>
        <motion.h2 className={s.bleedTitle} style={{ fontVariationSettings: settings }}>
          It knows when you are wrong.
        </motion.h2>
        <p className={s.bleedBody}>Every trade gets exit rules before any money moves. Price, time and loss rules live in a smart contract, so they fire even when the agent is offline.</p>

        <ul className={s.ruleRows}>
          {RULES.map((r, i) => (
            <li key={r.tag}>
              <span className={s.ruleTag}>[ {r.tag} ]</span>
              <motion.span
                className={s.ruleBig}
                initial={reduce ? false : { opacity: 0, x: -60, fontVariationSettings: '"wdth" 150, "wght" 900' }}
                whileInView={{ opacity: 1, x: 0, fontVariationSettings: '"wdth" 70, "wght" 900' }}
                viewport={{ once: true, amount: 0.6 }}
                transition={{ type: "spring", stiffness: 70, damping: 16, delay: i * 0.08 }}
              >
                {r.big}
              </motion.span>
              <span className={s.ruleText}>{r.rule}</span>
              <div className={s.ruleGauge}>
                <div className={s.gauge} aria-label={`${r.now}, ${r.left}`}>
                  <motion.span
                    className={s.gaugeFill}
                    initial={reduce ? false : { width: "0%" }}
                    whileInView={{ width: `${Math.max(r.position, 0.02) * 100}%` }}
                    viewport={{ once: true, amount: 0.8 }}
                    transition={{ type: "spring", stiffness: 40, damping: 12, delay: 0.25 + i * 0.12 }}
                  />
                  <span className={s.gaugeZone} />
                </div>
                <div className={s.ruleMeta}>
                  <span>{r.now}</span>
                  <span>{r.left}</span>
                </div>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
