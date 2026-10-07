import type { Metadata } from "next";
import StyxShell from "./_styx/StyxShell";
import { styxDisplay } from "./_styx/fonts";
import HomeSimple from "./_home/HomeSimple";
import { isStyxV2 } from "@/lib/pay-v2/switch";

/**
 * / , the landing page: since 2026-09-29 the scene of the front end Spizz
 * made for Styx, then the devnet app itself, how it works and three links
 * (see ./_home/HomeSimple.tsx).
 *
 * This file is a SERVER component on purpose. The old page was "use client"
 * because it needed useT(), and a client component cannot export `metadata`,
 * which left the tab title as the root layout's "PROTOCOL-01", and
 * app/layout.tsx is off limits. So the copy lives in ./_home/HomeSimple.tsx
 * ("use client", where useT() belongs) and the page keeps only the metadata and
 * the StyxShell frame.
 *
 * Overriding `title` and `description` here also replaces the site-wide
 * description, which called the protocol "the ultimate privacy-first protocol
 * for secure transactions and anonymous interactions". Nothing about Styx is
 * anonymous today, so that sentence cannot survive on the page a stranger lands
 * on first.
 *
 * openGraph and twitter are restated because Next replaces each nested object
 * outright at the closest segment that defines it, and the root layout's copy
 * carries the retired brand. They deliberately carry NO `images`: the inherited
 * asset is /01-miku.png, the anime art of the retired identity, and this file
 * was still pointing both cards at it. Leaving `images` out is what takes it off
 * this route, which is the same fix app/(pay)/app/page.tsx and
 * app/waitlist/page.tsx already apply. The twitter card is therefore `summary`,
 * which needs no image, instead of `summary_large_image`, which does. Choosing a
 * Styx share image is an asset decision and stays upstream: there is no
 * Styx-branded file in public/ to point at yet.
 *
 * chrome defaults to true: StyxHeader and StyxFooter are the site chrome, and the
 * footer keeps the discreet /admin/waitlist entrance. `overlay` lets the header
 * rest clear on the landing's veil until the page scrolls. `styxDisplay` is the
 * serif with its optical-size axis, for the headline only (see fonts.ts).
 *
 * [2026-09-29] The description names what the landing now says in words: 1 SOL
 * notes, proofs checked on-chain, and the deployment's knowledge of the older
 * note it hands out (the claims survey of the redesign, E5). It no longer
 * names ML-KEM: a description that does must also say the keys come from the
 * Ed25519 wallet key (F65), and a link preview has no room for both.
 */

// [2026-10-07] With the v2 switch on (styx.cash since 2026-10-07): any amount from one private balance, no older note
// handed out. Same discipline: devnet, test SOL, no external audit, no mainnet.
const DESCRIPTION = isStyxV2()
  ? "Private payments on Solana: any amount up to 10 SOL from one private balance, with hash-based STARK proofs checked on-chain. Live on Solana devnet since 2026-10-07: test SOL, not externally audited, no mainnet deployment."
  : "Private payments on Solana. 1 SOL notes in a shielded pool, hash-based STARK proofs checked on-chain, and a deployment that knows the older note it hands you. Devnet only, test SOL, not externally audited, no mainnet deployment.";

export const metadata: Metadata = {
  title: "Styx Protocol: private payments on Solana",
  description: DESCRIPTION,
  openGraph: {
    title: "Styx Protocol: private payments on Solana",
    description: DESCRIPTION,
    type: "website",
    locale: "en_US",
  },
  twitter: {
    card: "summary",
    title: "Styx Protocol: private payments on Solana",
    description: DESCRIPTION,
  },
};

export default function Home() {
  return (
    <StyxShell overlay className={styxDisplay.variable}>
      <HomeSimple />
    </StyxShell>
  );
}
