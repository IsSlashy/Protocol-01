import type { Metadata } from "next";

/**
 * The page itself is a client component, so it cannot export metadata. Without
 * this file /roadmap inherits the root layout's title, which still carries the
 * retired identity. Same pattern as app/careers/layout.tsx.
 */
export const metadata: Metadata = {
  title: "Roadmap · Styx Protocol",
  description:
    "What Styx Protocol runs on devnet today, what was built and then paused or retired, and what is being built next. Not externally audited, and there is no mainnet deployment.",
  openGraph: {
    title: "Roadmap · Styx Protocol",
    description:
      "Shipped, paused, retired, in progress and planned work on Styx Protocol. Solana devnet only, not externally audited.",
    type: "website",
  },
};

export default function RoadmapLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
