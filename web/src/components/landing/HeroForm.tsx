"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import s from "@/app/(site)/landing.module.css";

const EXAMPLES = ["Memory chips stay in short supply", "Gold hits a new high", "AI keeps driving power demand"];

export function HeroForm() {
  const router = useRouter();
  const [text, setText] = useState("Quantum computing stocks will have a strong Q1");
  const [amount, setAmount] = useState("50");

  function submit(e: FormEvent) {
    e.preventDefault();
    const q = new URLSearchParams({ text: text.trim(), amount: amount.replace(/[^0-9.]/g, "") || "50" });
    router.push(`/new?${q.toString()}`);
  }

  return (
    <form className={s.heroForm} onSubmit={submit}>
      <div className={s.inputRow}>
        <label className={s.takeField}>
          <span className={s.srOnly}>Your take</span>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder="Type a market opinion"
            maxLength={280}
            rows={1}
            required
          />
        </label>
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
        {EXAMPLES.map((ex) => (
          <button key={ex} type="button" className={s.example} onClick={() => setText(ex)}>
            {ex}
          </button>
        ))}
      </div>
    </form>
  );
}
