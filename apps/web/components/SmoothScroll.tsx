"use client";

import { usePathname } from "next/navigation";
import { ReactLenis } from "lenis/react";
import "lenis/dist/lenis.css";
import type { ReactNode } from "react";

/**
 * SmoothScroll — buttery, interpolated wheel/trackpad scrolling (Lenis), the
 * same feel as ghostwareos.com. Root mode binds to window, so position:fixed
 * (DepthBackground, the Styx header) keeps working. `anchors` makes
 * in-page #links glide instead of jump. lerp ~0.09 = smooth but still snappy.
 */
export default function SmoothScroll({ children }: { children: ReactNode }) {
  // none in the SDK frame and its tab (/embed, sdkux-2026-10-17): Lenis cancels every wheel over its document, so a
  // wheel over the frame inline in a partner's card would never scroll the partner's page, nor the frame's own box
  const path = usePathname();
  if (path?.startsWith("/embed")) return <>{children}</>;
  return (
    <ReactLenis
      root
      options={{
        lerp: 0.09,
        smoothWheel: true,
        wheelMultiplier: 1,
        touchMultiplier: 1.5,
        anchors: true,
      }}
    >
      {children}
    </ReactLenis>
  );
}
