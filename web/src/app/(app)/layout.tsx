import type { ReactNode } from "react";
import { NavBar } from "@/components/NavBar";

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    // .app-shell scopes the small base reset beUI components expect (see globals.css)
    <div className="app-shell min-h-screen bg-background text-foreground">
      <NavBar />
      <main className="page">{children}</main>
    </div>
  );
}
