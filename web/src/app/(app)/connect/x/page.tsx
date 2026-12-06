"use client";

// X sends the user back here after sign-in (?state&code, or ?error when they cancel); this finishes the link and returns to /connect
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { rememberUsername, savedChallenge, setFlash } from "@/lib/bind";
import { ErrorBanner, Spinner } from "@/components/ui";

// a sign-in code works once: one exchange per code even when React runs the effect twice (strict mode)
const exchanges = new Map<string, Promise<void>>();

async function finish(q: URLSearchParams): Promise<void> {
  const state = q.get("state");
  const code = q.get("code");
  if (q.get("error")) throw new Error("X sign-in was cancelled.");
  if (!state || !code) throw new Error("X did not send a sign-in code.");
  // the state must be the one this browser started, so a link from someone else cannot bind their X account here
  if (savedChallenge()?.state !== state) throw new Error("This sign-in link is old or from another browser. Start again.");
  const res = await api.bindCompleteX(state, code);
  if (res.xUserId && res.xUsername) rememberUsername(res.xUserId, res.xUsername);
  setFlash(res.xUsername ? `X account @${res.xUsername} linked.` : "X account linked.");
}

export default function XCallbackPage() {
  const router = useRouter();
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    // read from location, not useSearchParams: this page only ever renders in the browser after a redirect
    const search = window.location.search;
    if (!exchanges.has(search)) exchanges.set(search, finish(new URLSearchParams(search)));
    let alive = true;
    exchanges
      .get(search)!
      .then(() => alive && router.replace("/connect"))
      .catch((err) => alive && setError(err));
    return () => {
      alive = false;
    };
  }, [router]);

  if (!error) return <Spinner label="Linking your X account…" />;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, maxWidth: 880, marginInline: "auto", width: "100%" }}>
      <ErrorBanner error={error} />
      <Link href="/connect" className="btn" style={{ alignSelf: "flex-start" }}>
        Back
      </Link>
    </div>
  );
}
