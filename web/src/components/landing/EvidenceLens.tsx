"use client";

import Image from "next/image";
import { animate, motion, useMotionTemplate, useMotionValue, useReducedMotion, useSpring, useTransform } from "motion/react";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import type React from "react";
import s from "@/app/(site)/landing.module.css";
import { EVIDENCE, EXAMPLE } from "./data";

// lens centre and radius in obj-glass-lens.webp (fractions of its width/height, measured).
// the glass scales with the board so it stays the same size relative to the cards on small screens
const glass = (w: number) => ({ w, x: 0.2937 * w, y: 0.3033 * ((w * 900) / 841), r: 0.2366 * w * 0.95 });

export function EvidenceLens() {
  const reduce = useReducedMotion();
  const board = useRef<HTMLDivElement>(null);
  const cards = useRef<Record<string, HTMLDivElement | null>>({});
  const [found, setFound] = useState<string[]>(reduce ? EVIDENCE.map((e) => e.id) : []);
  const [manual, setManual] = useState(false);

  const mx = useMotionValue(200);
  const my = useMotionValue(160);
  const x = useSpring(mx, { stiffness: 260, damping: 28 });
  const y = useSpring(my, { stiffness: 260, damping: 28 });
  const [g, setG] = useState(() => glass(300));
  const lensR = useMotionValue(g.r);
  const offX = useMotionValue(g.x);
  const offY = useMotionValue(g.y);
  const mask = useMotionTemplate`radial-gradient(circle ${lensR}px at ${x}px ${y}px, #000 98%, transparent 100%)`;
  const glassX = useTransform(() => x.get() - offX.get());
  const glassY = useTransform(() => y.get() - offY.get());

  useEffect(() => {
    const fit = () => {
      const w = board.current?.offsetWidth ?? 600;
      const next = glass(Math.round(Math.min(300, w * 0.5)));
      setG(next);
      lensR.set(next.r);
      offX.set(next.x);
      offY.set(next.y);
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [lensR, offX, offY]);

  const conviction = EXAMPLE.startConviction + EVIDENCE.filter((e) => found.includes(e.id)).reduce((a, e) => a + e.delta, 0);

  function check(px: number, py: number) {
    const b = board.current?.getBoundingClientRect();
    if (!b) return;
    for (const e of EVIDENCE) {
      const el = cards.current[e.id];
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const cx = px + b.left;
      const cy = py + b.top;
      if (cx > r.left - 10 && cx < r.right + 10 && cy > r.top - 10 && cy < r.bottom + 10) {
        setFound((f) => (f.includes(e.id) ? f : [...f, e.id]));
      }
    }
  }

  // without a mouse (touch, or idle) the lens tours the cards by itself
  useEffect(() => {
    if (reduce || manual) return;
    let i = 0;
    let stop = false;
    const tour = async () => {
      while (!stop) {
        const b = board.current?.getBoundingClientRect();
        const el = cards.current[EVIDENCE[i % EVIDENCE.length].id];
        if (b && el) {
          const r = el.getBoundingClientRect();
          const tx = r.left - b.left + r.width / 2;
          const ty = r.top - b.top + r.height / 2;
          await Promise.all([animate(mx, tx, { duration: 0.9, ease: [0.6, 0, 0.3, 1] }), animate(my, ty, { duration: 0.9, ease: [0.6, 0, 0.3, 1] })]);
          check(tx, ty);
        }
        await new Promise((r) => setTimeout(r, 650));
        i++;
      }
    };
    void tour();
    return () => {
      stop = true;
    };
  }, [manual, reduce, mx, my]);

  function move(e: PointerEvent<HTMLDivElement>) {
    if (e.pointerType !== "mouse") return;
    const b = board.current!.getBoundingClientRect();
    const px = e.clientX - b.left;
    const py = e.clientY - b.top;
    setManual(true);
    mx.set(px);
    my.set(py);
    check(px, py);
  }

  return (
    <section className={`${s.wrap} ${s.evidence}`}>
      <div>
        <p className={s.label}>[ Evidence ]</p>
        <h2 className={s.sectionTitle}>
          Keeps checking <span className={s.accent}>the facts.</span>
        </h2>
        <p className={s.body}>Prices and news move a conviction score. A low score trims the position. A lower one closes it.</p>
        <div className={s.meter} aria-live="polite">
          <span className={s.meterLabel}>Conviction</span>
          <motion.span key={conviction} className={s.meterValue} initial={reduce ? false : { scale: 1.25, color: "#f0461b" }} animate={{ scale: 1, color: "#161513" }}>
            {conviction}%
          </motion.span>
          <div className={s.meterTrack}>
            <motion.span className={s.meterFill} animate={{ width: `${conviction}%` }} transition={{ type: "spring", stiffness: 90, damping: 16 }} />
            <span className={s.meterMark} style={{ left: "40%" }} data-label="trim" />
            <span className={`${s.meterMark} ${s.meterExit}`} style={{ left: "20%" }} data-label="exit" />
          </div>
          <span className={s.meterHint}>{found.length < EVIDENCE.length ? `${found.length} of ${EVIDENCE.length} findings checked: move the lens over them` : "All findings checked"}</span>
        </div>
      </div>

      <div ref={board} className={s.board} onPointerMove={move} onPointerLeave={() => setManual(false)}>
        {/* plain layer: what you see without the lens */}
        {EVIDENCE.map((e) => (
          <div key={e.id} ref={(el) => void (cards.current[e.id] = el)} className={`${s.clip} ${found.includes(e.id) ? s.clipFound : ""}`} style={{ "--x": `${e.x}%`, "--y": `${e.y}%`, "--mx": `${e.mx}%`, "--my": `${e.my}%`, rotate: `${e.rot}deg` } as React.CSSProperties}>
            <span className={s.clipSource}>{e.source}</span>
            <span className={s.clipText}>{e.text}</span>
            <span className={s.clipScore}>{found.includes(e.id) ? (e.delta > 0 ? `+${e.delta}` : `−${Math.abs(e.delta)}`) : "?"}</span>
          </div>
        ))}
        {/* lens layer: the same cards, scored and inked, visible only inside the glass */}
        <motion.div className={s.lensLayer} style={{ maskImage: mask, WebkitMaskImage: mask }} aria-hidden>
          {EVIDENCE.map((e) => (
            <div key={e.id} className={`${s.clip} ${s.clipLens}`} style={{ "--x": `${e.x}%`, "--y": `${e.y}%`, "--mx": `${e.mx}%`, "--my": `${e.my}%`, rotate: `${e.rot}deg` } as React.CSSProperties}>
              <span className={s.clipSource}>{e.source}</span>
              <span className={s.clipText}>{e.text}</span>
              <span className={e.delta > 0 ? s.clipUp : s.clipDown}>{e.delta > 0 ? `+${e.delta}` : `−${Math.abs(e.delta)}`}</span>
            </div>
          ))}
        </motion.div>
        <motion.div className={s.glassCursor} style={{ x: glassX, y: glassY, width: g.w }} aria-hidden>
          <Image src="/obj-glass-lens.webp" alt="" width={841} height={900} sizes="300px" />
        </motion.div>
      </div>
    </section>
  );
}

