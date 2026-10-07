import { isStyxV2 } from "@/lib/pay-v2/switch";

/**
 * The devnet line of the content pages (founder, careers, explorer, extension): with the v2 switch on, the status as it
 * stands since 2026-10-07 (v2site.status: live on devnet, not externally audited, v1 the fallback); off, today's line.
 */
export function statusKey(part: "tag" | "body"): string {
  return `${isStyxV2() ? "v2site.status" : "contentStatus"}.${part}`;
}
