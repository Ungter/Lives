import Link from "next/link";
import { Closing } from "@/components/landing/Closing";
import { REPO_URL } from "@/components/landing/data";
import { EvidenceLens } from "@/components/landing/EvidenceLens";
import { ExitRules } from "@/components/landing/ExitRules";
import { Hero } from "@/components/landing/Hero";
import { HowItWorks } from "@/components/landing/HowItWorks";
import { Marquee } from "@/components/landing/Marquee";
import { ProofStamp } from "@/components/landing/ProofStamp";
import s from "./landing.module.css";

function Brand() {
  return (
    <>
      <span className={s.brandDot} aria-hidden />
      Hunch <span className={s.brandSub}>(on Hedera)</span>
    </>
  );
}

export default function Landing() {
  return (
    <div className={s.page}>
      <Link href="/new" className={s.announce}>
        Built on Hedera. Write your first hunch <span aria-hidden>→</span>
      </Link>

      <header className={`${s.wrap} ${s.nav}`}>
        <Link href="/" className={s.brand}>
          <Brand />
        </Link>
        <nav className={s.navLinks}>
          <a href="#how">How it works</a>
          <span aria-hidden>{"//"}</span>
          <Link href="/takes">Live hunches</Link>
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

      <Hero />
      <ExitRules />
      <Marquee />
      <HowItWorks />
      <EvidenceLens />
      <ProofStamp />
      <Closing />

      <footer className={`${s.wrap} ${s.footer}`}>
        <span className={s.brand}>
          <Brand />
        </span>
        <span>Runs on Hedera · SaucerSwap · Chainlink · Pyth</span>
        <a href={REPO_URL} target="_blank" rel="noreferrer">
          GitHub
        </a>
      </footer>
    </div>
  );
}
