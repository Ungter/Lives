"use client";
// The take's morph (src/lib/morph.ts). Contract placeholder: the morph framework replaces this component; pages render it as
// <MorphView takeId={id} variant="card" /> in the /takes list and <MorphView takeId={id} variant="full" /> on a take's page.
export interface MorphViewProps {
  takeId: string;
  /** card: compact tile for the list; full: the whole panel on the take page. */
  variant?: "card" | "full";
}

export function MorphView(_props: MorphViewProps) {
  return null;
}

export default MorphView;
