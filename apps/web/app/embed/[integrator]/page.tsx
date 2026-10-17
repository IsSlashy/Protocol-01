import type { Metadata } from "next";
import { integrators } from "@/lib/embed/integrators";
import EmbedFrameClient from "./EmbedFrameClient";

/**
 * /embed/<integrator>: the SDK v2's frame on a partner's page (sdkv2-2026-10-17, founder picks of 2026-10-14 to 10-17).
 * Only that integrator's origins may frame it (next.config.mjs, lib/embed/integratorList.mjs); the request arrives by
 * postMessage after the checks of lib/embed/protocol.ts, never in the URL, so no server log holds an amount or a link.
 * One page per integrator of the build; any other id is a 404.
 */
export const metadata: Metadata = {
  title: "Styx",
  robots: { index: false, follow: false },
};

export const dynamicParams = false;

export function generateStaticParams() {
  return integrators().map((i) => ({ integrator: i.id }));
}

export default async function EmbedPage({ params }: { params: Promise<{ integrator: string }> }) {
  const { integrator } = await params;
  return <EmbedFrameClient integratorId={integrator} />;
}
