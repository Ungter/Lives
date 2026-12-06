"use client";

// Owner key (API_ACCESS_TOKEN on the server). A public API answers reads for everyone; composing, confirming, exits, profile changes,
// approvals and bindings need this key. It stays in this browser (localStorage) and goes out as `Authorization: Bearer <key>`.
import { useState, useSyncExternalStore } from "react";
import { API_URL, api, isDemo } from "@/lib/api";
import { getOwnerKey, onOwnerKeyChange, setOwnerKey } from "@/lib/owner-key";
import { cn } from "@/lib/utils";
import { Panel } from "./ProposalReview";
import { Badge } from "./ui";

const field = "border border-line-2 bg-paper font-mono text-ink outline-none transition-colors placeholder:text-muted-foreground/60";
const hint = "text-[12.5px] leading-[1.4] text-muted-foreground";

type Check = "idle" | "checking" | "ok" | "wrong" | "open" | "unreachable";

export function OwnerKey() {
  const saved = useSyncExternalStore(onOwnerKeyChange, getOwnerKey, () => undefined);
  const [draft, setDraft] = useState("");
  const [check, setCheck] = useState<Check>("idle");

  // Probe: a PUT /profile with an invalid body answers 401 when the key is missing or wrong, 400 when the key is accepted (nothing saved).
  async function verify() {
    setCheck("checking");
    try {
      await api.putProfile({ riskDial: 99 } as never);
      setCheck(isDemo() ? "unreachable" : "open");
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (isDemo() || status === 0) setCheck("unreachable");
      else if (status === 401) setCheck("wrong");
      else setCheck("ok");
    }
  }

  function save() {
    setOwnerKey(draft);
    setDraft("");
    void verify();
  }

  function clear() {
    setOwnerKey(undefined);
    setCheck("idle");
  }

  const badge = saved ? <Badge tone={check === "wrong" ? "bad" : "good"}>{check === "wrong" ? "Wrong key" : "Key set"}</Badge> : <Badge tone="neutral">Visitor</Badge>;
  const status: Record<Check, string> = {
    idle: saved ? "Key saved in this browser." : "Without the key you can read hunches; creating or changing anything is refused.",
    checking: "Checking the key with the API…",
    ok: "The API accepts this key.",
    wrong: "The API refused this key.",
    open: "The API has no owner key set: anyone can write. Set API_ACCESS_TOKEN on the server before exposing it.",
    unreachable: `Cannot reach the API at ${API_URL}.`,
  };

  return (
    <Panel title="Owner key" aside={badge}>
      <p className="m-0 mb-4 max-w-[62ch] text-[15px] leading-normal text-ink-2">
        The public API is read-only for visitors. Paste the owner key (API_ACCESS_TOKEN) to compose, confirm, exit and change settings from this browser.
      </p>
      <div className="flex flex-wrap items-center gap-2.5">
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? "••••••••  (saved)" : "Owner key"}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && draft.trim()) save();
          }}
          className={cn(field, "h-10 min-w-0 flex-1 basis-[240px] px-2.5 text-[14px] focus:border-brand")}
        />
        <button type="button" className="btn primary" disabled={!draft.trim()} onClick={save}>
          Save
        </button>
        {saved && (
          <>
            <button type="button" className="btn" disabled={check === "checking"} onClick={verify}>
              Check
            </button>
            <button type="button" className="btn danger" onClick={clear}>
              Forget
            </button>
          </>
        )}
      </div>
      <small className={cn(hint, "mt-2 block", check === "wrong" && "text-warn")}>{status[check]}</small>
    </Panel>
  );
}
