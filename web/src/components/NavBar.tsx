"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Fragment, useEffect, useState } from "react";
import { api, onDemoChange, type Meta } from "@/lib/api";
import { ThemeToggle } from "./motion/theme-toggle";
import { Badge } from "./ui";

const LINKS = [
  { href: "/new", label: "New hunch" },
  { href: "/takes", label: "Hunches" },
  { href: "/profile", label: "Profile" },
];

export function NavBar() {
  const path = usePathname();
  const [meta, setMeta] = useState<Meta | null>(null);
  const [demo, setDemo] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .meta()
      .then((m) => alive && setMeta(m))
      .catch(() => undefined);
    const off = onDemoChange((on) => alive && setDemo(on));
    return () => {
      alive = false;
      off();
    };
  }, []);

  return (
    <header className="nav">
      <Link href="/" className="brand">
        <span className="brand-word">
          Hunch
          <span className="brand-mark" aria-hidden />
        </span>
        <span className="brand-sub">(on Hedera)</span>
      </Link>
      <nav>
        {LINKS.map((l, i) => (
          <Fragment key={l.href}>
            {i > 0 && (
              <span className="sep" aria-hidden>
                {"//"}
              </span>
            )}
            <Link href={l.href} className={path.startsWith(l.href) ? "active" : undefined}>
              {l.label}
            </Link>
          </Fragment>
        ))}
      </nav>
      <div className="nav-meta">
        {demo && (
          <Badge tone="warn" title="The API is not reachable, so the app shows sample data. Nothing is saved or sent.">
            demo data
          </Badge>
        )}
        {meta && <Badge tone="info">{meta.network}</Badge>}
        {meta && (
          <Badge tone={meta.dryRun ? "neutral" : "bad"} title={meta.dryRun ? "LIVE_TX is off: nothing is sent to the network" : "LIVE_TX=1: transactions are sent"}>
            {meta.dryRun ? "dry-run" : "live"}
          </Badge>
        )}
        <ThemeToggle
          variant="circle"
          start="top-right"
          className="ml-1 size-[30px] shrink-0 border border-line-2 text-ink-2 transition-colors hover:border-ink hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
          iconClassName="size-4"
          labels={{ switchToDark: "Switch to dark mode", switchToLight: "Switch to light mode" }}
        />
      </div>
    </header>
  );
}
