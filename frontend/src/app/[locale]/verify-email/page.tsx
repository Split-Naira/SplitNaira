import type { Metadata } from "next";
import { VerifyEmailView } from "@/components/account/VerifyEmailView";

// The verification token travels in the URL: keep it out of Referer headers and indexes.
export const metadata: Metadata = {
  title: "Verify email · SplitNaira",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function VerifyEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const { token } = await searchParams;
  return <VerifyEmailView token={typeof token === "string" && token ? token : null} />;
}
