"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api, isDemo, type BindStatus, type Network } from "@/lib/api";
import { challenge, forgetChallenge, takeFlash, usernameOf } from "@/lib/bind";
import { signWithWallet, walletConfigured } from "@/lib/wallet";
import s from "./connect.module.css";
import { Badge, Card, ErrorBanner, Notice, Spinner } from "./ui";

// what the bot understands (src/xbot/grammar.ts), with a sample amount
const COMMANDS = [
  { cmd: "in 50", does: "Buy $50 of the post's idea" },
  { cmd: "fade 50", does: "Bet $50 against it" },
  { cmd: "if HBAR < 0.2, in 50", does: "Buy once the price gets there" },
  { cmd: "status", does: "How your hunch is doing" },
  { cmd: "trim 25", does: "Sell 25% of it" },
  { cmd: "exit", does: "Sell all of it" },
];

export function XConnect() {
  const [status, setStatus] = useState<BindStatus | null>(null);
  const [network, setNetwork] = useState<Network>("testnet");
  const [flash, setFlash] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<"x" | "wallet" | null>(null);
  const [manual, setManual] = useState<{ text: string; account: string; signature: string } | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.all([api.bindStatus(), api.meta().catch(() => null)])
      .then(([st, meta]) => {
        if (!alive) return;
        setStatus(st);
        if (meta) setNetwork(meta.network);
        setFlash(takeFlash());
      })
      .catch((err) => alive && setError(err));
    return () => {
      alive = false;
    };
  }, []);

  if (!status) return error ? <ErrorBanner error={error} /> : <Spinner label="Loading…" />;

  const xName = status.xUserId ? usernameOf(status.xUserId) : null;
  const demo = isDemo();
  const walletOk = demo || walletConfigured();

  async function connectX() {
    setBusy("x");
    setError(null);
    try {
      // a used or expired challenge cannot sign in again: always start fresh for X
      forgetChallenge();
      window.location.assign((await challenge()).authorizeUrl);
    } catch (err) {
      setError(err);
      setBusy(null);
    }
  }

  async function linkWallet(accountId: string, signature: string, state: string) {
    const next = await api.bindWallet(state, accountId, signature);
    setStatus(next);
    setManual(null);
    setFlash(`Wallet ${next.hederaAccount} linked.`);
  }

  async function connectWallet() {
    setBusy("wallet");
    setError(null);
    setFlash(null);
    try {
      const c = await challenge();
      // demo data: no wallet is opened, a sample account stands in
      const signed = demo ? { accountId: "0.0.5005005", signature: "demo" } : await signWithWallet(c.challenge, network);
      await linkWallet(signed.accountId, signed.signature, c.state);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  async function openManual() {
    setError(null);
    try {
      setManual({ text: (await challenge()).challenge, account: "", signature: "" });
    } catch (err) {
      setError(err);
    }
  }

  async function submitManual(e: FormEvent) {
    e.preventDefault();
    if (!manual) return;
    setBusy("wallet");
    setError(null);
    try {
      await linkWallet(manual.account.trim(), manual.signature.trim(), (await challenge()).state);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className={s.page}>
      <div className={s.head}>
        <h1>Hunch from X</h1>
        <p>Reply to any post, tag the Hunch bot and say how much. It trades the post&apos;s idea inside your limits.</p>
      </div>
      <ErrorBanner error={error} />
      {flash && <Notice tone="good">{flash}</Notice>}

      <Card title="Link once" aside={<Badge tone={status.bound ? "good" : "neutral"}>{status.bound ? "ready" : `${Number(Boolean(status.xUserId)) + Number(Boolean(status.hederaAccount))} of 2 done`}</Badge>}>
        <ol className={s.steps}>
          <li className={s.step} data-done={Boolean(status.xUserId)}>
            <span className={s.num}>1</span>
            <div className={s.what}>
              <strong>X account</strong>
              <span>Proves the posts are yours.</span>
            </div>
            <div className={s.act}>
              {status.xUserId ? (
                <span className={s.linked}>✓ {xName ? `@${xName}` : `id ${status.xUserId}`}</span>
              ) : (
                <button type="button" className="btn primary" disabled={busy !== null} onClick={connectX}>
                  {busy === "x" ? "Opening X…" : "Connect X"}
                </button>
              )}
            </div>
          </li>

          <li className={s.step} data-done={Boolean(status.hederaAccount)}>
            <span className={s.num}>2</span>
            <div className={s.what}>
              <strong>Wallet</strong>
              <span>Proves the money is yours. You sign a message; nothing is paid or sent.</span>
            </div>
            <div className={s.act}>
              {status.hederaAccount ? (
                <span className={s.linked}>✓ {status.hederaAccount}</span>
              ) : (
                <button type="button" className="btn primary" disabled={busy !== null || !walletOk} onClick={connectWallet} title={walletOk ? undefined : "Set NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID to turn this on"}>
                  {busy === "wallet" ? "Waiting for wallet…" : "Connect HashPack"}
                </button>
              )}
            </div>
          </li>
        </ol>

        {!status.hederaAccount && (
          <div className={s.manual}>
            {!walletOk && <p className={s.hint}>Wallet sign-in isn&apos;t switched on yet. You can sign the message yourself instead.</p>}
            {manual ? (
              <form onSubmit={submitManual} className={s.manualForm}>
                <label className={s.field}>
                  <span>Message to sign</span>
                  <pre className={s.challenge}>{manual.text}</pre>
                  <button type="button" className={s.copy} onClick={() => navigator.clipboard.writeText(manual.text)}>
                    copy
                  </button>
                </label>
                <div className={s.row}>
                  <label className={s.field}>
                    <span>Account</span>
                    <input value={manual.account} onChange={(e) => setManual({ ...manual, account: e.target.value })} placeholder="0.0.1234" pattern="\d+\.\d+\.\d+" required />
                  </label>
                  <label className={s.field}>
                    <span>Signature</span>
                    <input value={manual.signature} onChange={(e) => setManual({ ...manual, signature: e.target.value })} placeholder="hex or base64" required />
                  </label>
                </div>
                <div className={s.manualActions}>
                  <button type="button" className="btn" onClick={() => setManual(null)}>
                    Cancel
                  </button>
                  <button className="btn primary" disabled={busy !== null}>
                    {busy === "wallet" ? "Checking…" : "Link wallet"}
                  </button>
                </div>
              </form>
            ) : (
              <button type="button" className={s.textBtn} onClick={openManual}>
                Sign manually instead
              </button>
            )}
          </div>
        )}
      </Card>

      <Card title="What to post">
        <p className={s.lead}>Reply to the post you believe in. Tag the bot, then one of these:</p>
        <dl className={s.commands}>
          {COMMANDS.map((c) => (
            <div key={c.cmd}>
              <dt>{c.cmd}</dt>
              <dd>{c.does}</dd>
            </div>
          ))}
        </dl>
        <p className={s.hint}>Your profile limits still apply. Bigger hunches wait for your approval here. The bot replies in the thread when it buys, trims or sells.</p>
      </Card>
    </div>
  );
}
