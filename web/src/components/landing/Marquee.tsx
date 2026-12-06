import s from "@/app/(site)/landing.module.css";
import { HUNCHES } from "./data";

// two crossing tapes: what people bet on, and what the agent checks
export function Marquee() {
  const hunches = [...HUNCHES, ...HUNCHES];
  const checks = ["Price", "Time", "Loss", "Evidence", "Recorded on Hedera", "Price", "Time", "Loss", "Evidence", "Recorded on Hedera"];
  return (
    <div className={s.tapes} aria-hidden>
      <div className={`${s.tape} ${s.tapeInk}`}>
        <div className={s.tapeTrack}>
          {[0, 1].map((k) => (
            <span key={k} className={s.tapeRun}>
              {hunches.map((h, i) => (
                <span key={i}>
                  {h}
                  <i className={s.tapeDot} />
                </span>
              ))}
            </span>
          ))}
        </div>
      </div>
      <div className={`${s.tape} ${s.tapeAccent}`}>
        <div className={`${s.tapeTrack} ${s.tapeReverse}`}>
          {[0, 1].map((k) => (
            <span key={k} className={s.tapeRun}>
              {checks.map((c, i) => (
                <span key={i}>
                  {c}
                  <i className={s.tapeStar}>✦</i>
                </span>
              ))}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
