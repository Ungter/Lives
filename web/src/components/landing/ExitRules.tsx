"use client";

import { motion, useInView, useReducedMotion } from "motion/react";
import { useRef } from "react";
import s from "@/app/(site)/landing.module.css";
import { RULES } from "./data";

const EASE = [0.2, 0.7, 0.2, 1] as const;

export function ExitRules() {
  const reduce = useReducedMotion();
  // each line rises out of its own mask once the title is on screen. the trigger watches the title,
  // not the lines: a line hidden below its mask never counts as visible
  const title = useRef<HTMLHeadingElement>(null);
  const shown = useInView(title, { once: true, amount: 0.5 });
  const rise = (i: number) =>
    reduce ? {} : { initial: { y: "120%" }, animate: { y: shown ? "0%" : "120%" }, transition: { duration: 0.8, ease: EASE, delay: i * 0.09 } };

  return (
    <section className={s.bleed}>
      {/* the ticket's melt lands here: this liquid edge is the top of the section */}
      <div className={s.liquid} aria-hidden />
      <div className={`${s.wrap} ${s.bleedInner}`}>
        <p className={s.label}>[ Exit rules ]</p>
        <h2 ref={title} className={s.bleedTitle}>
          <span className={s.line}>
            <motion.span {...rise(0)}>It knows when</motion.span>
          </span>
          <span className={s.line}>
            <motion.span {...rise(1)}>you are wrong.</motion.span>
          </span>
        </h2>
        <p className={s.bleedBody}>Every trade gets exit rules before any money moves. Price, time and loss rules live in a smart contract, so they fire even when the agent is offline.</p>

        <ul className={s.ruleRows}>
          {RULES.map((r, i) => (
            <motion.li
              key={r.tag}
              initial={reduce ? false : { opacity: 0, y: 18 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, amount: 0.8 }}
              transition={{ duration: 0.6, ease: EASE, delay: 0.1 + i * 0.08 }}
            >
              <span className={s.ruleTag}>[ {r.tag} ]</span>
              <span className={s.ruleBig}>{r.big}</span>
              <span className={s.ruleText}>{r.rule}</span>
              <div className={s.ruleGauge}>
                <div className={s.gauge} aria-label={`${r.now}, ${r.left}`}>
                  <motion.span
                    className={s.gaugeFill}
                    initial={reduce ? false : { width: "0%" }}
                    whileInView={{ width: `${Math.max(r.position, 0.02) * 100}%` }}
                    viewport={{ once: true, amount: 0.8 }}
                    transition={{ duration: 1.1, ease: EASE, delay: 0.35 + i * 0.1 }}
                  />
                  <span className={s.gaugeZone} />
                </div>
                <div className={s.ruleMeta}>
                  <span>{r.now}</span>
                  <span>{r.left}</span>
                </div>
              </div>
            </motion.li>
          ))}
        </ul>
      </div>
    </section>
  );
}
