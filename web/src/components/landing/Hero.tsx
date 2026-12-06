"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { animate, motion, useMotionTemplate, useMotionValue, useReducedMotion, useScroll, useTransform } from "motion/react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import s from "@/app/(site)/landing.module.css";
import { EXAMPLE, HUNCHES } from "./data";

export function Hero() {
  const router = useRouter();
  const reduce = useReducedMotion();
  const ref = useRef<HTMLElement>(null);
  const ticketRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(EXAMPLE.text);
  const [amount, setAmount] = useState("50");
  const [melting, setMelting] = useState(false);

  // headline lands squeezed from wide, then stretches back out as the hero scrolls away
  const base = useMotionValue(reduce ? 54 : 150);
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start start", "end start"] });
  const wdth = useTransform(() => base.get() + scrollYProgress.get() * 70);
  const wght = useTransform(scrollYProgress, [0, 1], [900, 500]);
  const settings = useMotionTemplate`"wdth" ${wdth}, "wght" ${wght}`;
  useEffect(() => {
    if (reduce) return;
    const a = animate(base, 54, { type: "spring", stiffness: 60, damping: 14, delay: 0.15 });
    return () => a.stop();
  }, [base, reduce]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const q = new URLSearchParams({ text: text.trim() || EXAMPLE.text, amount: amount.replace(/[^0-9.]/g, "") || "50" });
    // the ticket melts harder, then the composer takes over
    setMelting(true);
    window.setTimeout(() => router.push(`/new?${q.toString()}`), reduce ? 0 : 900);
  }

  return (
    <section ref={ref} className={`${s.hero} ${melting ? s.melting : ""}`}>
      <motion.h1 className={s.heroTitle} style={{ fontVariationSettings: settings }}>
        <span className={s.accent}>Trade what</span>
        <span>you believe.</span>
      </motion.h1>

      <div className={`${s.wrap} ${s.heroBelow}`}>
        <form id="hero-form" className={s.heroForm} onSubmit={submit}>
          <p className={s.lede}>Write a market hunch on the ticket. An AI agent buys a basket that wins if you are right, and sells it the moment you are proven wrong.</p>
          <div className={s.heroRow}>
            <label className={s.amountField}>
              <span aria-hidden>$</span>
              <span className={s.srOnly}>Amount in dollars</span>
              <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" maxLength={7} required />
            </label>
            <button className={s.btn} type="submit">
              [ Build trade ]
            </button>
          </div>
          <div className={s.examples}>
            <span className={s.examplesLabel}>Try</span>
            {HUNCHES.slice(1).map((h) => (
              <button
                key={h}
                type="button"
                className={s.example}
                onClick={() => {
                  setText(h);
                  ticketRef.current?.focus();
                }}
              >
                {h}
              </button>
            ))}
          </div>
        </form>
      </div>

      <div className={s.heroArt}>
        <Image src="/hero-hand.webp" alt="A hand holding a paper ticket that melts into colour" width={1344} height={1680} priority sizes="(max-width: 960px) 90vw, 46vw" />
        {/* the ticket is the input: text sits on its printed dashes (measured from the artwork: -10.4deg, 9.22% of the width apart) */}
        <div className={s.ticket}>
          <span className={s.ticketHead} aria-hidden>
            Hunch · ${amount || "0"}
          </span>
          <label className={s.srOnly} htmlFor="hunch">
            Your hunch
          </label>
          <textarea
            id="hunch"
            ref={ticketRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            form="hero-form"
            maxLength={60}
            rows={3}
            spellCheck={false}
            className={text.length > 48 ? s.ticketSmall : undefined}
          />
        </div>
        <span className={s.ticketHint} aria-hidden>
          write on the ticket →
        </span>
        <Image src="/drip-streams.webp" alt="" width={380} height={961} className={s.streams} aria-hidden unoptimized />
        <Image src="/drip-puddle.webp" alt="" width={900} height={214} className={s.puddle} aria-hidden unoptimized />
      </div>
    </section>
  );
}
