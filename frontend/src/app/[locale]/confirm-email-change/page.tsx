import type { Metadata } from "next";
import { ConfirmEmailChangeView } from "@/components/account/ConfirmEmailChangeView";

// The confirmation token travels in the URL: keep it out of Referer headers and indexes.
export const metadata: Metadata = {
  title: "Confirm email change · SplitNaira",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function ConfirmEmailChangePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const { token } = await searchParams;
  return <ConfirmEmailChangeView token={typeof token === "string" && token ? token : null} />;
}
