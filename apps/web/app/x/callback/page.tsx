import { notFound } from "next/navigation";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import XPopupClient from "../XPopupClient";
import { xPopupMetadata } from "../metadata";

export const metadata = xPopupMetadata;

/**
 * /x/callback?code&state: where X sends the receiver back (the one callback URL each integrator adds to its X app). The
 * code reaches this site's server in the request line (single-use, 30 s, useless without the popup's PKCE verifier and
 * the integrator's secret); the page wipes it from the address bar and seals it to the worker.
 */
export default function XCallbackPage() {
  if (!isStyxV2()) notFound();
  return <XPopupClient mode="callback" />;
}
