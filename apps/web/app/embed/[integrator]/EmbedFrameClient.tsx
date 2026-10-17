"use client";

import dynamic from "next/dynamic";

// the frame reads its parent, its storage and the chain: browser only
const EmbedFrame = dynamic(() => import("@/components/embed/EmbedFrame"), { ssr: false });

export default function EmbedFrameClient({ integratorId }: { integratorId: string }) {
  return <EmbedFrame integratorId={integratorId} />;
}
