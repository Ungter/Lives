import { Composer } from "@/components/Composer";

export default async function NewTakePage({ searchParams }: { searchParams: Promise<{ text?: string; amount?: string }> }) {
  const { text, amount } = await searchParams;
  const initialAmount = amount && Number(amount) > 0 ? amount : undefined;
  return <Composer initialText={text?.slice(0, 2000)} initialAmount={initialAmount} />;
}
