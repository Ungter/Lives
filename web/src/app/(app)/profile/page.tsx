import { BindX } from "@/components/BindX";
import { ProfileEditor } from "@/components/ProfileEditor";

export default function ProfilePage() {
  return (
    <>
      <ProfileEditor />
      <section id="trade-from-x" aria-label="Linked accounts" className="mx-auto flex w-full max-w-[920px] scroll-mt-24 flex-col gap-3 pb-24">
        <span className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Linked accounts</span>
        <BindX />
      </section>
    </>
  );
}
