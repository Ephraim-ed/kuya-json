import type { Metadata } from "next";
import ShortLinkLoader from "@/components/ShortLinkLoader";

export const metadata: Metadata = {
  title: "Opening shared workspace — Kuya Json",
  robots: { index: false, follow: false },
};

export default async function ShortSharePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <ShortLinkLoader id={id} />;
}
