"use client";

import Image from "next/image";
import Link from "next/link";
import { motion, useInView, useReducedMotion } from "motion/react";
import { useRef, useState } from "react";
import s from "@/app/(site)/landing.module.css";
import { Icon } from "./Icons";

// heads or tails: the coin flips in, lands on the button and melts into it
export function Closing() {
  const reduce = useReducedMotion();
  const ref = useRef<HTMLElement>(null);
  const inView = useInView(ref, { once: true, amount: 0.6 });
  const [flips, setFlips] = useState(0);
  const [landed, setLanded] = useState(!!reduce);
  const turns = (inView ? 1 : 0) + flips;

  return (
    <section ref={ref} className={`${s.wrap} ${s.cta}`}>
      <h2 className={s.ctaTitle}>
        Got a <span className={s.accent}>hunch?</span>
      </h2>
      <div className={s.ctaAction}>
        <motion.button
          type="button"
          className={s.coin}
          aria-label="Flip the coin"
          onClick={() => {
            setLanded(false);
            setFlips((f) => f + 1);
          }}
          initial={false}
          animate={reduce ? {} : { rotateY: turns * 1800 + (turns % 2 ? 0 : 0), y: turns ? [0, -260, 0] : 0 }}
          transition={{ duration: 1.5, ease: [0.3, 0, 0.2, 1], y: { duration: 1.5, times: [0, 0.45, 1], ease: ["easeOut", "easeIn"] } }}
          onAnimationComplete={() => turns && setLanded(true)}
        >
          <span className={s.coinFace}>
            <Image src="/coin-front.webp" alt="" width={640} height={640} sizes="150px" />
          </span>
          <span className={`${s.coinFace} ${s.coinBack}`}>
            <Image src="/coin-back.webp" alt="" width={640} height={640} sizes="150px" />
          </span>
        </motion.button>
        {/* the coin's lower rim melts on landing and drips into the button. coordinates match the 150px coin
            (centre 75,75, radius 74); the ink pattern and rough filter are defined in ProofStamp's svg defs */}
        <svg className={`${s.coinDrip} ${landed ? s.coinDripOn : ""}`} viewBox="0 0 150 186" aria-hidden>
          <path
            filter="url(#stamp-rough)"
            fill="url(#rainbow-ink)"
            d="M9 108C25 98 35 116 50 106C62 98 72 114 86 104C100 96 112 114 126 104C132 101 137 104 141 108A74 74 0 0 1 108 140C107 160 104 172 104 178C104 186 96 186 96 178C96 168 95 155 92 146A74 74 0 0 1 80 149C79 165 78 176 78 182C78 190 70 190 70 182C70 172 69 160 68 149A74 74 0 0 1 52 145C51 156 49 164 49 168C49 175 42 175 42 168C42 160 41 152 39 140A74 74 0 0 1 9 108Z"
          />
        </svg>
        <Link href="/new" className={`${s.btn} ${s.btnLg} ${s.ctaBtn}`}>
          [ Start a hunch ] <Icon name="arrow" size={18} />
        </Link>
      </div>
    </section>
  );
}
