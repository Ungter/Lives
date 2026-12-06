import { BindX } from "@/components/BindX";
import { OwnerKey } from "@/components/OwnerKey";
import { ProfileEditor } from "@/components/ProfileEditor";
import { StockEligibility } from "@/components/StockEligibility";

export default function ProfilePage() {
  return (
    <>
      <section id="owner-key" aria-label="Owner key" className="mx-auto flex w-full max-w-[920px] scroll-mt-24 flex-col gap-3 pb-10 pt-2">
        <span className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Access</span>
        <OwnerKey />
      </section>
      <ProfileEditor />
      <section id="tokenized-stocks" aria-label="Tokenized stocks" className="mx-auto flex w-full max-w-[920px] scroll-mt-24 flex-col gap-3 pb-10">
        <span className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Tokenized stocks</span>
        <StockEligibility />
      </section>
      <section id="trade-from-x" aria-label="Linked accounts" className="mx-auto flex w-full max-w-[920px] scroll-mt-24 flex-col gap-3 pb-24">
        <span className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Linked accounts</span>
        <BindX />
      </section>
    </>
  );
}
