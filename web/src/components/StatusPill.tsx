"use client";

import { AnimatedBadge, type AnimatedBadgeStatus } from "@/components/motion/animated-badge";
import { statusLabel, statusTone, type Tone } from "@/lib/format";
import { cn } from "@/lib/utils";

const TONE: Record<Tone, AnimatedBadgeStatus> = { good: "success", warn: "warning", bad: "danger", info: "info", neutral: "neutral" };

/** A take's display status as beUI's animated badge (rolls when the status changes), in the app's mono label style. */
export function StatusPill({ status, className }: { status: string; className?: string }) {
  const tone = status === "executing" || status === "pending" ? "loading" : TONE[statusTone(status)];
  return (
    <AnimatedBadge status={tone} size="sm" contentKey={status} className={cn("rounded-none font-mono font-medium uppercase tracking-[0.06em]", className)}>
      {statusLabel(status)}
    </AnimatedBadge>
  );
}
