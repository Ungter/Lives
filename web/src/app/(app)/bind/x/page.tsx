"use client";
// X sign-in return address (X_REDIRECT_URI = <web origin>/bind/x): finishes the X step of "Trade from X", then back to /profile.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Panel } from "@/components/ProposalReview";
import { ErrorBanner, Spinner } from "@/components/ui";
import { bindApi, rememberXUser } from "@/lib/bind";

export default function BindXCallbackPage() {
  const router = useRouter();
  // the code is single use: never send it twice (React runs effects twice in development)
  const ran = useRef(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    const finish = async () => {
      const q = new URLSearchParams(window.location.search);
      const denied = q.get("error");
      const state = q.get("state");
      const code = q.get("code");
      if (denied) throw new Error(denied === "access_denied" ? "X sign-in was cancelled." : `X sign-in failed: ${denied}`);
      if (!state || !code) throw new Error("This is the return address for the X sign-in. Start from your profile.");
      const s = await bindApi.completeX(state, code);
      if (s.xUserId) rememberXUser({ id: s.xUserId, ...(s.xUsername ? { username: s.xUsername } : {}) });
      router.replace("/profile#trade-from-x");
    };
    finish().catch(setError);
  }, [router]);

  return (
    <div className="mx-auto w-full max-w-[640px]">
      <Panel title="Trade from X">
        {error ? (
          <div className="flex flex-col items-start gap-3">
            <ErrorBanner error={error} />
            <Link href="/profile#trade-from-x" className="btn">
              Back to profile
            </Link>
          </div>
        ) : (
          <Spinner label="Finishing X sign-in…" />
        )}
      </Panel>
    </div>
  );
}
