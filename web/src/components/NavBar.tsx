"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { api, type Meta } from "@/lib/api";
import { Badge } from "./ui";

const LINKS = [
  { href: "/new", label: "Compose" },
  { href: "/takes", label: "Takes" },
  { href: "/profile", label: "Profile" },
];

export function NavBar() {
  const path = usePathname();
  const [meta, setMeta] = useState<Meta | null>(null);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .meta()
      .then((m) => alive && (setMeta(m), setOffline(false)))
      .catch(() => alive && setOffline(true));
    return () => {
      alive = false;
    };
  }, []);

  return (
    <header className="nav">
      <Link href="/" className="brand">
        <span className="brand-mark" aria-hidden />
        Hunch <span className="brand-sub">(on Hedera)</span>
      </Link>
      <nav>
        {LINKS.map((l) => {
          const active = path.startsWith(l.href);
          return (
            <Link key={l.href} href={l.href} className={active ? "active" : undefined}>
              {l.label}
            </Link>
          );
        })}
      </nav>
      <div className="nav-meta">
        {offline && <Badge tone="bad">API offline</Badge>}
        {meta && <Badge tone="info">{meta.network}</Badge>}
        {meta && (
          <Badge tone={meta.dryRun ? "warn" : "bad"} title={meta.dryRun ? "LIVE_TX is off: nothing is sent to the network" : "LIVE_TX=1: transactions are sent"}>
            {meta.dryRun ? "dry-run" : "live transactions"}
          </Badge>
        )}
      </div>
    </header>
  );
}
