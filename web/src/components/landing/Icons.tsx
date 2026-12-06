// 24px stroke icons for the landing page; one set so line weight and corners match everywhere
import type { SVGProps } from "react";

const PATHS = {
  pen: "M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4",
  basket: "M3 9h18l-2 11H5L3 9zM8 9l3-6M16 9l-3-6M9 13v4M15 13v4",
  shield: "M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3zM9 12l2 2 4-4",
  loss: "M3 7l6 6 4-4 8 8M15 17h6v-6",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2",
  gauge: "M4 16a8 8 0 1 1 16 0M12 16l4-5",
  check: "M5 12.5l4.5 4.5L19 7.5",
  arrow: "M5 12h14M13 6l6 6-6 6",
  ext: "M14 5h5v5M19 5l-8 8M17 14v5H5V7h5",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 24, ...rest }: { name: IconName; size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden {...rest}>
      <path d={PATHS[name]} />
    </svg>
  );
}
