import Image from "next/image";
import Link from "next/link";
import s from "@/app/(site)/landing.module.css";
import { EXAMPLE } from "./data";
import { Icon } from "./Icons";

export function Hero() {
  return (
    <section className={s.hero}>
      <h1 className={s.heroTitle}>
        <span className={s.line}>
          <span className={s.accent}>Trade what</span>
        </span>
        <span className={s.line}>
          <span>you believe.</span>
        </span>
      </h1>

      <div className={`${s.wrap} ${s.heroBelow}`}>
        <p className={s.lede}>Write a market hunch in plain words. An AI agent buys a basket that wins if you are right, and sells it the moment you are proven wrong.</p>
        <div className={s.heroActions}>
          <Link href="/new" className={`${s.btn} ${s.btnLg}`}>
            [ Open app ] <Icon name="arrow" size={18} />
          </Link>
          <a href="#proof" className={`${s.btn} ${s.btnLg} ${s.btnGhost}`}>
            [ Proof ]
          </a>
        </div>
      </div>

      <div className={s.heroStage}>
        <div className={s.heroArt}>
          <Image src="/hero-hand.webp" alt="A hand holding a paper ticket that melts into colour" width={1344} height={1680} priority sizes="(max-width: 960px) 90vw, 46vw" />
          {/* the hunch is printed on the ticket's dashes (measured from the artwork: -10.4deg, 9.22% of the width apart) */}
          <div className={s.ticket} aria-hidden>
            <span className={s.ticketHead}>Hunch · ${EXAMPLE.inUsd}</span>
            <p className={s.ticketText}>{EXAMPLE.text}</p>
          </div>
          <Image src="/drip-streams.webp" alt="" width={380} height={961} className={s.streams} aria-hidden unoptimized />
          <Image src="/drip-puddle.webp" alt="" width={900} height={214} className={s.puddle} aria-hidden unoptimized />
        </div>
      </div>
    </section>
  );
}
