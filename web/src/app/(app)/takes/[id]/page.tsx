import { TakeDetail } from "@/components/TakeDetail";

export default async function TakePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <TakeDetail id={id} />;
}
