"use client";
// The take's morph: the live panel the agent built for its basket (src/lib/morph.ts). Pages render it as
// <MorphView takeId={id} variant="card" /> in the /takes list and <MorphView takeId={id} variant="full" /> on a take's page.
// It polls GET /takes/:id/morph (every ~15 s, the morph's fastest pulse), pauses while the tab is hidden, and runs the morph's
// actions through the API, which answers with the updated morph.
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiClientError } from "@/lib/api";
import { newRequestId, pollMs, regenerateMorph, runMorphAction, type Morph, type MorphAction, type MorphBlock } from "@/lib/morph";
import { Actions, type RunAction } from "./actions";
import { Activity, Allocation, Header, Legs, Rules, Sparkline, Stats, Text } from "./blocks";
import { ago } from "./format";
import s from "./morph.module.css";

export interface MorphViewProps {
  takeId: string;
  /** card: compact tile for the list; full: the whole panel on the take page. */
  variant?: "card" | "full";
}

type Toast = { tone: "good" | "bad" | "neutral"; text: string };

function useMorph(takeId: string) {
  const [morph, setMorphState] = useState<Morph | null | undefined>(undefined);
  const [error, setError] = useState<string | undefined>();
  const morphRef = useRef<Morph | null | undefined>(undefined);

  const setMorph = useCallback((next: Morph | null) => {
    morphRef.current = next;
    setMorphState(next);
  }, []);

  const load = useCallback(async () => {
    try {
      setMorph(await api.getMorph(takeId));
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      if (morphRef.current === undefined) setMorph(null);
    }
  }, [takeId, setMorph]);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!alive) return;
      if (typeof document === "undefined" || document.visibilityState !== "hidden") await load();
      if (alive) timer = setTimeout(tick, pollMs(morphRef.current));
    };
    void tick();
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  return { morph, setMorph, error, reload: load };
}

function Block({ block, morph, compact, busy, run }: { block: MorphBlock; morph: Morph; compact: boolean; busy: boolean; run: RunAction }) {
  const live = morph.live;
  switch (block.kind) {
    case "header":
      return <Header block={block} live={live} compact={compact} />;
    case "stats":
      return <Stats block={block} />;
    case "allocation":
      return <Allocation block={block} live={live} />;
    case "legs":
      return <Legs block={block} live={live} compact={compact} />;
    case "rules":
      return <Rules block={block} live={live} />;
    case "sparkline":
      return <Sparkline block={block} live={live} compact={compact} />;
    case "activity":
      return <Activity block={block} live={live} />;
    case "text":
      return <Text block={block} />;
    case "actions": {
      if (compact) return null; // the tile sits inside a link: controls live on the take page
      const actions = block.ids.map((id) => morph.actions.find((a) => a.id === id)).filter((a): a is MorphAction => a !== undefined);
      return <Actions actions={actions} live={live} busy={busy} run={run} />;
    }
  }
}

function Skeleton({ variant }: { variant: "card" | "full" }) {
  return (
    <div className={`${s.root} ${variant === "card" ? s.card : s.full}`} aria-busy="true" aria-label="Loading the panel">
      <div className={s.skeleton} style={{ width: "55%", height: 16 }} />
      <div className={s.skeleton} style={{ width: "100%", height: variant === "card" ? 36 : 64 }} />
      <div className={s.skeleton} style={{ width: "80%" }} />
    </div>
  );
}

export function MorphView({ takeId, variant = "full" }: MorphViewProps) {
  const { morph, setMorph, error } = useMorph(takeId);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast | undefined>();
  const compact = variant === "card";

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(undefined), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  const run: RunAction = useCallback(
    async (action, input) => {
      setBusy(true);
      setToast(undefined);
      try {
        if (action.kind === "regenerate") {
          const out = await regenerateMorph(takeId);
          setMorph(out.morph);
          setToast({ tone: "good", text: `Rebuilt the panel (${out.morph.generator === "llm" ? "agent layout" : "template layout"}).` });
        } else {
          const out = await runMorphAction(takeId, action.id, { ...input, ...(action.kind === "trim" ? { requestId: newRequestId() } : {}) });
          setMorph(out.morph);
          setToast({ tone: "good", text: out.result.message });
        }
      } catch (err) {
        setToast({ tone: "bad", text: err instanceof ApiClientError || err instanceof Error ? err.message : String(err) });
      } finally {
        setBusy(false);
      }
    },
    [takeId, setMorph],
  );

  if (morph === undefined) return <Skeleton variant={variant} />;
  if (morph === null) {
    if (compact) return null;
    return error ? (
      <div className={`${s.root} ${s.full}`}>
        <p className={s.empty}>The live panel is unavailable right now: {error}</p>
      </div>
    ) : null;
  }

  const blocks = compact ? morph.card.blocks : morph.blocks;
  return (
    <motion.section
      className={`${s.root} ${compact ? s.card : s.full}`}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: "easeOut" }}
      aria-label={morph.title}
      data-morph-revision={morph.revision}
    >
      <span className={s.accent} data-tone={morph.tone} aria-hidden />
      {blocks.map((block, i) => (
        <motion.div key={`${block.kind}-${i}`} layout="position" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: Math.min(i, 8) * 0.03 }}>
          <Block block={block} morph={morph} compact={compact} busy={busy} run={run} />
        </motion.div>
      ))}
      {!compact ? (
        <>
          <AnimatePresence>
            {toast ? (
              <motion.div key={toast.text} className={s.toast} data-tone={toast.tone} role="status" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
                {toast.text}
              </motion.div>
            ) : null}
          </AnimatePresence>
          <div className={s.footer}>
            <span>
              {morph.generator === "llm" ? "Laid out by the agent" : "Template layout"} · rev {morph.revision}
              {morph.live.dryRun ? " · dry run" : ""}
            </span>
            <span>
              live {ago(morph.live.asOf)}
              {morph.live.missing.length ? ` · unavailable: ${morph.live.missing.join(", ")}` : ""}
              {error ? " · reconnecting" : ""}
            </span>
          </div>
        </>
      ) : null}
    </motion.section>
  );
}

export default MorphView;
