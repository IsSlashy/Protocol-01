/**
 * The v2 switch of the classic web app (founder 2026-10-04, point 7). OFF by default.
 *
 * `process.env.NEXT_PUBLIC_STYX_V2` is written as a literal so Next inlines it at build time: the switch is a
 * build-time value, the same on the server and in the browser. Only the exact string "1" turns it on. OFF, every
 * screen renders exactly as before; ON, the classic screens show a free amount field where they offered 1 SOL.
 */
export function isStyxV2(): boolean {
  return process.env.NEXT_PUBLIC_STYX_V2 === "1";
}
