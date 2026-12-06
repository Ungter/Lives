"use client";
// /profile "Trade from X": link an X account (OAuth sign-in, read-only) and the Hedera wallet it trades for (a signed challenge),
// so mentioning the bot under a post can open and manage hunches for this user. Routes: src/xbot/routes.ts.

import { Check, Copy } from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { bindApi, clearPending, knownXUser, loadPending, savePending, type BindStatus, type PendingBind } from "@/lib/bind";
import { cn } from "@/lib/utils";
import { Panel } from "./ProposalReview";
import { Badge, ErrorBanner, Notice, Spinner } from "./ui";

const BOT_HANDLE = process.env.NEXT_PUBLIC_X_BOT_HANDLE ?? "HunchOnHedera";
const ACCOUNT_ID = /^\d+\.\d+\.\d+$/;
const label = "font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground";
const hint = "text-[12.5px] leading-[1.4] text-muted-foreground";
const field = "border border-line-2 bg-paper font-mono text-ink outline-none transition-colors placeholder:text-muted-foreground/60";

type Busy = "x" | "challenge" | "wallet" | null;

function Step({ n, title, done, value, children }: { n: number; title: string; done: boolean; value?: string; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[28px_minmax(0,1fr)] gap-x-3 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <span
        aria-hidden
        className={cn("flex size-7 items-center justify-center border font-mono text-[12px]", done ? "border-good bg-good-bg text-good" : "border-line-2 text-muted-foreground")}
      >
        {done ? <Check className="size-3.5" strokeWidth={2.5} /> : n}
      </span>
      <div className="flex min-w-0 flex-col gap-2.5">
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h3 className="m-0 text-[15px] font-semibold text-ink">
            {title}
            <span className="sr-only">{done ? " (linked)" : " (not linked)"}</span>
          </h3>
          {value && <span className="min-w-0 truncate font-mono text-[13px] text-ink-2">{value}</span>}
        </div>
        {children}
      </div>
    </li>
  );
}

function CopyButton({ text, what }: { text: string; what: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn"
      aria-label={`Copy ${what}`}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

export function BindX() {
  const [status, setStatus] = useState<BindStatus | null>(null);
  // read once on mount; the first paint is the loading state either way, so server and client markup agree
  const [pending, setPending] = useState<PendingBind | null>(() => loadPending());
  const [xUser] = useState<{ id: string; username?: string } | null>(() => knownXUser());
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [accountId, setAccountId] = useState("");
  const [signature, setSignature] = useState("");
  const [linked, setLinked] = useState(false);

  useEffect(() => {
    bindApi.status().then(setStatus).catch(setError);
  }, []);

  async function challenge(): Promise<string> {
    const s = await bindApi.start();
    const p: PendingBind = { state: s.state, challenge: s.challenge, expiresAt: s.expiresAt };
    savePending(p);
    setPending(p);
    return s.authorizeUrl;
  }

  async function signInWithX() {
    setBusy("x");
    setError(null);
    try {
      window.location.assign(await challenge());
    } catch (err) {
      setError(err);
      setBusy(null);
    }
  }

  async function newChallenge() {
    setBusy("challenge");
    setError(null);
    try {
      await challenge();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  async function linkWallet(e: FormEvent) {
    e.preventDefault();
    if (!pending) return;
    setBusy("wallet");
    setError(null);
    try {
      const s = await bindApi.wallet(pending.state, accountId.trim(), signature.trim());
      setStatus(s);
      clearPending();
      setPending(null);
      setSignature("");
      setLinked(s.bound);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  const title = "Trade from X";
  if (!status) return <Panel title={title}>{error ? <ErrorBanner error={error} /> : <Spinner label="Loading links…" />}</Panel>;

  const xDone = Boolean(status.xUserId);
  const walletDone = Boolean(status.hederaAccount);
  const xLabel = status.xUserId ? (xUser?.id === status.xUserId && xUser.username ? `@${xUser.username}` : `id ${status.xUserId}`) : undefined;
  const expiresAt = pending ? new Date(pending.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  const accountOk = ACCOUNT_ID.test(accountId.trim());
  const signCommand = pending ? `npm run xbot:sign -- ${pending.state}` : "";

  return (
    <Panel title={title} aside={status.bound ? <Badge tone="good">Ready</Badge> : <Badge tone="warn">Not linked</Badge>}>
      <p className="m-0 mb-4 max-w-[62ch] text-[15px] leading-normal text-ink-2">
        Reply to a post with <b className="font-semibold text-ink">@{BOT_HANDLE} in 50</b>, <code>status</code> or <code>exit</code> and the agent acts for you, inside the limits above. It needs to know your X account and the Hedera wallet it trades for.
      </p>
      <div className="flex flex-col gap-3">
        <ErrorBanner error={error} />
        {linked && <Notice tone="good">Linked. Mention @{BOT_HANDLE} under a post to start a hunch.</Notice>}
      </div>

      <ol className="m-0 mt-1 flex list-none flex-col gap-4 p-0">
        <Step n={1} title="X account" done={xDone} value={xLabel}>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={cn("btn", !xDone && "primary")} disabled={busy !== null} onClick={signInWithX}>
              {busy === "x" ? "Opening X…" : xDone ? "Switch account" : "Sign in with X"}
            </button>
            <small className={hint}>Read-only. Hunch learns which account you are, nothing else.</small>
          </div>
        </Step>

        <Step n={2} title="Hedera wallet" done={walletDone} value={status.hederaAccount}>
          {pending ? (
            <form onSubmit={linkWallet} className="flex flex-col gap-3.5">
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={label}>Sign this exact text</span>
                  <CopyButton text={pending.challenge} what="message" />
                </div>
                <pre className={cn(field, "m-0 overflow-x-auto whitespace-pre-wrap break-all p-3 text-[12.5px] leading-normal")}>{pending.challenge}</pre>
                <small className={hint}>With your wallet&apos;s sign-message feature. Valid until {expiresAt}.</small>
              </div>
              <div className="grid gap-x-5 gap-y-3.5 [grid-template-columns:repeat(auto-fit,minmax(200px,1fr))]">
                <label className="flex min-w-0 flex-col gap-1.5">
                  <span className={label}>Account ID</span>
                  <input
                    value={accountId}
                    onChange={(e) => setAccountId(e.target.value)}
                    placeholder="0.0.1234"
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={accountId.trim() !== "" && !accountOk}
                    className={cn(field, "h-10 px-3 text-[14px] focus:border-brand", accountId.trim() !== "" && !accountOk && "border-bad")}
                  />
                </label>
                <label className="flex min-w-0 flex-col gap-1.5">
                  <span className={label}>Signature</span>
                  <textarea
                    value={signature}
                    onChange={(e) => setSignature(e.target.value)}
                    rows={2}
                    placeholder="hex or base64"
                    autoComplete="off"
                    spellCheck={false}
                    className={cn(field, "min-h-10 resize-y px-3 py-2 text-[13px] focus:border-brand")}
                  />
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button className="btn primary" disabled={busy !== null || !accountOk || signature.trim() === ""}>
                  {busy === "wallet" ? "Checking…" : walletDone ? "Switch wallet" : "Link wallet"}
                </button>
                <button type="button" className="btn" disabled={busy !== null} onClick={() => (clearPending(), setPending(null))}>
                  Cancel
                </button>
              </div>
              <div className="flex flex-col gap-1.5 border-t border-line pt-3">
                <span className={label}>Testing with the operator account</span>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <code className="min-w-0 max-w-full truncate">{signCommand}</code>
                  <CopyButton text={signCommand} what="command" />
                </div>
                <small className={hint}>Signs this message with the operator key in .env and prints the account ID and signature to paste above.</small>
              </div>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className={cn("btn", xDone && !walletDone && "primary")} disabled={busy !== null} onClick={newChallenge}>
                {busy === "challenge" ? "Preparing…" : walletDone ? "Switch wallet" : "Get the message to sign"}
              </button>
              <small className={hint}>You sign a short message to prove the account is yours. Nothing is sent on-chain.</small>
            </div>
          )}
        </Step>
      </ol>
    </Panel>
  );
}
