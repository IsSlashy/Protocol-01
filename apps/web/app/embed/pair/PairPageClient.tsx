"use client";

import dynamic from "next/dynamic";

// the tab reads its opener, its fragment and the wallets: browser only
const PairPage = dynamic(() => import("@/components/embed/PairPage"), { ssr: false });

export default function PairPageClient() {
  return <PairPage />;
}
