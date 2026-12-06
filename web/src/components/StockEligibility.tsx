"use client";
// /profile "Tokenized stocks": the disclaimer, a jurisdiction attestation signed with the wallet linked under "Trade from X"
// (hedera_signMessage over the exact text the API serves), and a withdraw. The API verifies the signature against the linked
// account's key on the mirror node (src/api/stocks-routes.ts); this page only collects it.

import { useEffect, useMemo, useState, type ChangeEvent } from "react";
import { api, type Meta } from "@/lib/api";
import { WALLETCONNECT_PROJECT_ID, WalletError, preferredExtension, signWithWallet, watchWalletExtensions, type WalletExtension, type WalletStage } from "@/lib/hedera-wallet";
import { countryOptions, isWalletNotLinked, stocksApi, type AttestationPreview, type StocksStatus } from "@/lib/stocks";
import { formatTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Panel } from "./ProposalReview";
import { Badge, ErrorBanner, Notice, Spinner } from "./ui";

const label = "font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground";
const hint = "text-[12.5px] leading-[1.4] text-muted-foreground";
const field = "border border-line-2 bg-paper font-mono text-ink outline-none transition-colors placeholder:text-muted-foreground/60";

const DISCLAIMER: { title: string; text: string }[] = [
  {
    title: "Tokens, not shares",
    text: "The stocks SODAX lists on Hedera mainnet are Robinhood Stock Tokens, issued by Robinhood Assets (Jersey) Ltd and minted on Hedera with no KYC or freeze key. They track a share price; they are not shares and carry no shareholder rights.",
  },
  {
    title: "Prices gap",
    text: "The tokens trade 24/7 against SODAX solvers while the underlying market has opening hours, so prices can jump when it reopens, over weekends and on news.",
  },
  {
    title: "Restricted places",
    text: "Robinhood does not offer these tokens to US persons and restricts them in Canada, the United Kingdom and Switzerland. Sanctioned countries are blocked too.",
  },
  {
    title: "Your attestation is the only gate",
    text: "Hunch does not check your identity. Signing below states where you live and that you may lawfully hold these tokens; you are responsible for that statement.",
  },
  {
    title: "Not investment advice",
    text: "The agent proposes trades from your own thesis. Nothing here is a recommendation. Trades are dry runs unless the server runs with LIVE_TX=1.",
  },
];

type Busy = "sign" | "withdraw" | "refresh" | null;

export function StockEligibility() {
  const [status, setStatus] = useState<StocksStatus | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [stage, setStage] = useState<WalletStage | null>(null);
  const [extensions, setExtensions] = useState<WalletExtension[]>([]);
  const [jurisdiction, setJurisdiction] = useState("");
  const [preview, setPreview] = useState<AttestationPreview | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const countries = useMemo(() => countryOptions(), []);

  useEffect(() => {
    stocksApi.status().then(setStatus).catch(setError);
    api
      .meta()
      .then(setMeta)
      .catch(() => undefined);
  }, []);
  useEffect(() => watchWalletExtensions(setExtensions), []);

  const blocked = useMemo(() => new Map((status?.blocked ?? []).map((b) => [b.code, b.reason])), [status]);

  async function refresh() {
    setBusy("refresh");
    setError(null);
    try {
      setStatus(await stocksApi.status());
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  async function choose(e: ChangeEvent<HTMLSelectElement>) {
    const code = e.target.value;
    setJurisdiction(code);
    setPreview(null);
    setAcknowledged(false);
    setDone(null);
    if (!code) return;
    try {
      const p = await stocksApi.attestation(code);
      // ignore a late answer for an earlier pick
      setPreview((prev) => (prev === null && code === e.target.value ? p : prev));
    } catch (err) {
      setError(err);
    }
  }

  async function sign() {
    if (!status?.linkedAccount || !preview) return;
    setBusy("sign");
    setError(null);
    setDone(null);
    try {
      const extension = preferredExtension(extensions);
      if (!extension) throw new WalletError("No Hedera wallet extension answered. Install or unlock HashPack, then reload this page.");
      const signed = await signWithWallet({ network: meta?.network ?? "testnet", message: preview.text, extension, onStage: setStage });
      if (signed.accountId !== status.linkedAccount)
        throw new WalletError(`The wallet signed with ${signed.accountId}, but ${status.linkedAccount} is the linked account. Switch accounts in the wallet and try again.`);
      const res = await stocksApi.attest(preview.jurisdiction, signed.signatureMap);
      setStatus(res);
      setAcknowledged(false);
      setDone(res.stocksEligible ? `Signed by ${signed.accountId}. Stock legs can now be proposed for you.` : (res.reason ?? "Recorded, but this jurisdiction is not eligible."));
    } catch (err) {
      if (isWalletNotLinked(err)) void stocksApi.status().then(setStatus).catch(() => undefined);
      setError(err);
    } finally {
      setBusy(null);
      setStage(null);
    }
  }

  async function withdraw() {
    setBusy("withdraw");
    setError(null);
    setDone(null);
    try {
      setStatus(await stocksApi.withdraw());
      setDone("Withdrawn. No new stock legs will be proposed for you.");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  const title = "Tokenized stocks";
  if (!status) return <Panel title={title}>{error ? <ErrorBanner error={error} /> : <Spinner label="Loading eligibility…" />}</Panel>;

  const record = status.record;
  const badge = !status.enabled ? (
    <Badge tone="neutral">Disabled</Badge>
  ) : status.stocksEligible ? (
    <Badge tone="good">Eligible</Badge>
  ) : record ? (
    <Badge tone="warn">Not eligible</Badge>
  ) : (
    <Badge tone="neutral">Not attested</Badge>
  );

  if (!status.enabled)
    return (
      <Panel title={title} aside={badge}>
        <div className="flex flex-col gap-3">
          <Notice>
            {status.demo
              ? "Tokenized stocks need the live API. Demo data shows them as off."
              : "Tokenized stocks are disabled by the operator (STOCKS_ENABLED is off). No stock legs are proposed or executed for anyone."}
          </Notice>
          <ErrorBanner error={error} />
        </div>
      </Panel>
    );

  const extension = preferredExtension(extensions);
  const walletName = extension?.name ?? "HashPack";
  const linked = status.linkedAccount;
  const canSign = Boolean(linked && preview && !preview.blocked && acknowledged && extension && WALLETCONNECT_PROJECT_ID && busy === null);
  const signLabel =
    busy === "sign" ? (stage === "connecting" ? `Approve in ${walletName}…` : stage === "signing" ? `Sign in ${walletName}…` : "Preparing…") : `Sign with ${walletName}`;
  const signHint = !WALLETCONNECT_PROJECT_ID
    ? "Wallet signing needs WALLETCONNECT_PROJECT_ID in .env (free at cloud.reown.com)."
    : !extension
      ? "Looking for a Hedera wallet extension… Install or unlock HashPack if none shows up."
      : busy === "sign"
        ? `Finish in the ${walletName} window.`
        : `Signs the text above with ${linked ?? "your linked account"}. Nothing is sent on-chain.`;

  return (
    <Panel title={title} aside={badge}>
      <p className="m-0 mb-4 max-w-[62ch] text-[15px] leading-normal text-ink-2">
        Stock legs (spot only, mainnet, via SODAX) are proposed only after you attest your country of residence with your linked wallet.
      </p>

      <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1 border border-line bg-paper px-3.5 py-2.5 text-[13.5px] text-ink-2">
        {record ? (
          <>
            <span>
              <span className={label}>Jurisdiction</span> <b className="font-mono font-semibold text-ink">{record.jurisdiction}</b>
            </span>
            <span>
              <span className={label}>{record.eligible ? "Attested" : "Updated"}</span> {formatTime(record.attestedAt)}
            </span>
            {!record.eligible && <span className="text-warn">{blocked.get(record.jurisdiction) ?? "Withdrawn"}</span>}
          </>
        ) : (
          <span>No attestation yet.</span>
        )}
        {meta && <span className="ml-auto font-mono text-[12px] text-muted-foreground">{meta.dryRun ? "dry-run" : "LIVE_TX=1"}</span>}
      </div>

      <section aria-labelledby="stocks-disclaimer" className="mb-4 border-l-[3px] border-warn bg-warn-bg px-4 py-3">
        <h3 id="stocks-disclaimer" className="m-0 mb-2 text-[14px] font-semibold text-ink">
          Read before attesting
        </h3>
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {DISCLAIMER.map((d) => (
            <li key={d.title} className="text-[13.5px] leading-[1.45] text-ink-2">
              <b className="font-semibold text-ink">{d.title}.</b> {d.text}
            </li>
          ))}
        </ul>
      </section>

      <div className="flex flex-col gap-3">
        <ErrorBanner error={error} />
        {done && <Notice tone={status.stocksEligible ? "good" : "warn"}>{done}</Notice>}
        {!linked && (
          <Notice tone="warn">
            <span>
              Link a Hedera wallet first: the attestation is signed with it. Use the <a href="#trade-from-x" className="font-semibold underline underline-offset-2">Trade from X</a> wallet step below
              {status.ownerKey ? " (or have the operator attest with STOCKS_OWNER_ADDRESS)" : ""}.{" "}
            </span>
            <button type="button" className="cursor-pointer border-0 bg-transparent p-0 underline underline-offset-2 disabled:opacity-50" disabled={busy !== null} onClick={refresh}>
              {busy === "refresh" ? "Checking…" : "Check again"}
            </button>
          </Notice>
        )}
      </div>

      <div className="mt-4 flex flex-col gap-3.5 border-t border-line pt-4">
        <label className="flex min-w-0 max-w-[420px] flex-col gap-1.5">
          <span className={label}>Country of residence</span>
          <select value={jurisdiction} onChange={choose} disabled={busy !== null} className={cn(field, "h-10 px-2.5 text-[14px] focus:border-brand")}>
            <option value="">Choose a country…</option>
            {countries.map((c) => {
              const reason = blocked.get(c.code);
              return (
                <option key={c.code} value={c.code} disabled={Boolean(reason)}>
                  {c.name} ({c.code}){reason ? ` — not available: ${reason}` : ""}
                </option>
              );
            })}
          </select>
          <small className={hint}>Unavailable countries are greyed out with the reason.</small>
        </label>

        {preview && (
          <div className="flex flex-col gap-1.5">
            <span className={label}>You sign this exact text</span>
            <pre className={cn(field, "m-0 overflow-x-auto whitespace-pre-wrap break-words p-3 text-[12.5px] leading-normal")}>{preview.text}</pre>
          </div>
        )}

        <label className={cn("flex max-w-[62ch] cursor-pointer items-start gap-2.5 text-[13.5px] leading-[1.45] text-ink-2", !preview && "cursor-default opacity-60")}>
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--brand)]" checked={acknowledged} disabled={!preview || busy !== null} onChange={(e) => setAcknowledged(e.target.checked)} />
          <span>I have read the notice above. These are tokens tracking a share price, not shares; I live in the country I chose and may lawfully hold them; Hunch has not checked this.</span>
        </label>

        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="btn primary" disabled={!canSign} onClick={sign}>
            {extension?.icon && busy !== "sign" && (
              // eslint-disable-next-line @next/next/no-img-element -- extension-provided data or remote icon, no optimisation wanted
              <img src={extension.icon} alt="" className="size-4" />
            )}
            <span>{signLabel}</span>
          </button>
          <small className={cn(hint, "min-w-0 flex-1 basis-[240px]")}>{signHint}</small>
        </div>

        {record?.eligible && (
          <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3.5">
            <button type="button" className="btn danger" disabled={busy !== null} onClick={withdraw}>
              {busy === "withdraw" ? "Withdrawing…" : "Withdraw eligibility"}
            </button>
            <small className={hint}>Stops new stock legs at once. Open positions are not sold.</small>
          </div>
        )}
      </div>
    </Panel>
  );
}
