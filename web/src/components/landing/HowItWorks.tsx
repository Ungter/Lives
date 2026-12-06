"use client";

import Image from "next/image";
import { motion, useMotionValueEvent, useReducedMotion, useScroll, useTransform } from "motion/react";
import { useEffect, useRef, useState } from "react";
import s from "@/app/(site)/landing.module.css";
import { BASKET, EXAMPLE, RULES } from "./data";

// pen nib in obj-pen.webp: 24.3% across, 97% down (measured); pen width comes from CSS (.pen)
const LINES = ["Quantum computing stocks", "will have a strong Q1"];
const nib = (penW: number) => ({ x: 0.243 * penW, y: 0.97 * ((penW * 900) / 867) });

// pinned section: vertical scroll drives three scenes sideways
export function HowItWorks() {
  const reduce = useReducedMotion();
  const ref = useRef<HTMLElement>(null);
  const lineRefs = useRef<(HTMLSpanElement | null)[]>([]);
  // width and baseline (from the stage top) of each written line, measured after layout
  const lines = useRef(LINES.map(() => ({ w: 500, base: 200 })));
  const penRef = useRef<HTMLDivElement>(null);
  const penW = useRef(290);
  const [scene, setScene] = useState(reduce ? 3 : 0);

  const { scrollYProgress: p } = useScroll({ target: ref, offset: ["start start", "end end"] });
  const x = useTransform(p, [0, 0.27, 0.38, 0.62, 0.73, 1], ["0vw", "0vw", "-100vw", "-100vw", "-200vw", "-200vw"]);
  const write = useTransform(p, [0.02, 0.24], reduce ? [1, 1] : [0, 1]);
  // the pen writes line one, then line two
  const part = (w: number, k: number) => Math.min(1, Math.max(0, w * LINES.length - k));
  const penX = useTransform(() => {
    const w = write.get();
    const k = Math.min(LINES.length - 1, Math.floor(w * LINES.length));
    return part(w, k) * lines.current[k].w - nib(penW.current).x;
  });
  const penY = useTransform(() => {
    const k = Math.min(LINES.length - 1, Math.floor(write.get() * LINES.length));
    return lines.current[k].base - nib(penW.current).y;
  });
  // ink lands black; only the last stretch behind the nib is still wet (rainbow)
  const inset = (v: number) => `inset(-30% ${(1 - v) * 100}% -30% 0)`;
  const wet = (v: number) => `inset(-30% ${(1 - v) * 100}% -30% ${Math.max(0, v - 0.14) * 100}%)`;
  const dry0 = useTransform(write, (w) => inset(part(w, 0)));
  const dry1 = useTransform(write, (w) => inset(part(w, 1)));
  const wet0 = useTransform(write, (w) => (part(w, 0) >= 1 ? "inset(0 100% 0 0)" : wet(part(w, 0))));
  const wet1 = useTransform(write, (w) => (part(w, 1) >= 1 ? "inset(0 100% 0 0)" : wet(part(w, 1))));
  const dry = [dry0, dry1];
  const wets = [wet0, wet1];
  const bar = useTransform(p, [0, 1], ["0%", "100%"]);

  useEffect(() => {
    const measure = () => {
      if (penRef.current) penW.current = penRef.current.offsetWidth;
      lineRefs.current.forEach((el, k) => {
        const stage = el?.parentElement?.parentElement;
        if (!el || !stage) return;
        const r = el.getBoundingClientRect();
        // the nib rests on the rule under the line
        lines.current[k] = { w: r.width, base: r.bottom - stage.getBoundingClientRect().top - 4 };
      });
    };
    measure();
    void document.fonts.ready.then(measure);
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  useMotionValueEvent(p, "change", (v) => {
    if (reduce) return;
    setScene(v > 0.8 ? 3 : v > 0.68 ? 2 : v > 0.38 ? 1 : 0);
  });

  const filled = scene >= 1;
  const tagsIn = scene >= 2;
  const locked = scene >= 3;

  return (
    <section ref={ref} id="how" className={s.how}>
      <div className={s.howSticky}>
        <div className={`${s.wrap} ${s.howTop}`}>
          <span className={s.label}>[ How it works ]</span>
          <div className={s.howBar}>
            <motion.span style={{ width: bar }} />
          </div>
        </div>
        <motion.div className={s.howTrack} style={{ x }}>
          {/* 01: the pen writes the hunch in rainbow ink */}
          <article className={s.scene}>
            <div className={s.sceneCopy}>
              <span className={s.sceneNum}>01</span>
              <h3 className={s.sceneTitle}>Write your hunch</h3>
              <p className={s.sceneBody}>Any market opinion, in plain words.</p>
            </div>
            <div className={s.penStage}>
              <span className={s.srOnly}>{EXAMPLE.text}</span>
              <div className={s.penLines} aria-hidden>
                {LINES.map((l, k) => (
                  <span key={l} ref={(el) => void (lineRefs.current[k] = el)} className={s.penText}>
                    <span className={s.penGhost}>{l}</span>
                    <motion.span className={s.penDry} style={{ clipPath: dry[k] }}>
                      {l}
                    </motion.span>
                    <motion.span className={s.penInk} style={{ clipPath: wets[k] }}>
                      {l}
                    </motion.span>
                  </span>
                ))}
              </div>
              <motion.div ref={penRef} className={s.pen} style={{ x: penX, y: penY }}>
                <Image src="/obj-pen.webp" alt="A fountain pen writing in rainbow ink" width={867} height={900} sizes="290px" />
              </motion.div>
            </div>
          </article>

          {/* 02: the basket fills with the positions */}
          <article className={s.scene}>
            <div className={s.sceneCopy}>
              <span className={s.sceneNum}>02</span>
              <h3 className={s.sceneTitle}>The agent builds a basket</h3>
              <p className={s.sceneBody}>Positions that gain if you are right.</p>
            </div>
            <div className={s.basketStage}>
              {BASKET.map((b, i) => (
                <motion.span
                  key={b.ticker}
                  className={s.chip}
                  style={{ left: `${30 + i * 16}%` }}
                  initial={false}
                  animate={filled ? { y: 0, rotate: [-14, 9, -6][i], opacity: 1 } : { y: -320, rotate: 0, opacity: 0 }}
                  transition={{ type: "spring", stiffness: 160, damping: 13, delay: filled ? i * 0.14 : 0 }}
                >
                  <b>{b.ticker}</b> {b.weight}%
                </motion.span>
              ))}
              <Image src="/obj-basket.webp" alt="A wire basket melting into colour" width={621} height={900} className={s.basketImg} sizes="300px" />
            </div>
          </article>

          {/* 03: the exit rules fly in and the lock snaps shut */}
          <article className={s.scene}>
            <div className={s.sceneCopy}>
              <span className={s.sceneNum}>03</span>
              <h3 className={s.sceneTitle}>Exit rules lock in first</h3>
              <p className={s.sceneBody}>Before any money moves.</p>
            </div>
            <div className={s.lockStage}>
              {RULES.map((r, i) => (
                <motion.span
                  key={r.tag}
                  className={s.ruleChip}
                  style={{ top: `${18 + i * 22}%` }}
                  initial={false}
                  animate={tagsIn ? { x: 150, y: 40 - i * 10, scale: 0.2, opacity: 0 } : { x: -40, y: 0, scale: 1, opacity: 1 }}
                  transition={{ type: "spring", stiffness: 90, damping: 15, delay: tagsIn ? i * 0.1 : 0 }}
                >
                  {r.rule}
                </motion.span>
              ))}
              <motion.div className={s.lockImgs} animate={locked ? { y: [0, 14, -4, 0] } : { y: 0 }} transition={{ duration: 0.45 }}>
                <motion.div animate={{ opacity: locked ? 0 : 1 }} transition={{ duration: 0.08 }}>
                  <Image src="/obj-lock-open.webp" alt="" width={413} height={900} sizes="240px" />
                </motion.div>
                <motion.div className={s.lockClosed} animate={{ opacity: locked ? 1 : 0 }} transition={{ duration: 0.08 }}>
                  <Image src="/obj-lock.webp" alt="A padlock, locked" width={440} height={900} sizes="240px" />
                </motion.div>
              </motion.div>
              <motion.span className={s.lockedMark} initial={false} animate={locked ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 1.6 }} transition={{ type: "spring", stiffness: 300, damping: 18 }}>
                Locked
              </motion.span>
            </div>
          </article>
        </motion.div>
      </div>
    </section>
  );
}
