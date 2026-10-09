import type { Metadata } from "next";

/**
 * A "use client" page cannot export metadata, which is why this layout exists.
 * Its only job is the title and description; the default export must keep
 * returning `children` untouched.
 */
export const metadata: Metadata = {
  title: "Security | Styx Protocol",
  description:
    "Who leads security at Styx Protocol, how to report a vulnerability and what is in scope. Solana devnet only, not externally audited.",
  alternates: { canonical: "https://styx.cash/security" },
};

export default function SecurityLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
