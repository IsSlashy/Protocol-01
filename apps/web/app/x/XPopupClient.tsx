"use client";

import dynamic from "next/dynamic";

// the popup reads its fragment, its query and its tab's storage: browser only
const XPopup = dynamic(() => import("@/components/xlock/XPopup"), { ssr: false });

export default function XPopupClient({ mode }: { mode: "login" | "callback" }) {
  return <XPopup mode={mode} />;
}
