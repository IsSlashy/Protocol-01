import type { Metadata } from "next";
import StyxShell from "../_styx/StyxShell";
import WaitlistHero from "./WaitlistHero";
import WaitlistBands from "./WaitlistBands";
import "./waitlist.css";

/**
 * /waitlist, the signup page.
 *
 * This file stays a SERVER component so it can export metadata, which means it
 * cannot call t(): t() is a context hook. So it holds no copy at all. Everything
 * a visitor reads is delegated to two client children:
 *   ./WaitlistHero  the masthead: overline, title, lede, and the form panel
 *                   (./WaitlistJoin, #join) in its lower field
 *   ./WaitlistBands the three evidence bands and the two exits at the foot
 * Every sentence in both is a t() call.
 *
 * Deliberately NOT added: app/waitlist/layout.tsx. It would wrap
 * confirmed/invalid/removed too and give them a second header and footer.
 */

/**
 * The root layout (app/layout.tsx) still carries the retired identity in
 * `keywords`, `authors`, `openGraph` and `twitter`, and Next merges those into
 * every route that does not restate them. Each nested object is replaced
 * outright by the closest segment that defines it, so restating openGraph and
 * twitter here is what takes all of that off this route, including the image.
 */
export const metadata: Metadata = {
  title: "Waitlist · Styx Protocol",
  description:
    "Join the Styx Protocol waitlist. Double opt-in, one reminder, an unsubscribe link that deletes the record, and a page that lists every field it stores. Solana devnet, not externally audited.",
  keywords: [
    "styx protocol",
    "waitlist",
    "solana",
    "devnet",
    "stealth addresses",
    "stark proofs",
    "hash-based proofs",
  ],
  authors: [{ name: "Styx Protocol" }],
  openGraph: {
    title: "Waitlist · Styx Protocol",
    description:
      "Double opt-in, one reminder, and an unsubscribe link that deletes the record. Styx Protocol runs on Solana devnet and has not been externally audited.",
    type: "website",
  },
  twitter: {
    // summary, not summary_large_image: there is no share image on this route,
    // and the large card renders as a blank slab without one.
    card: "summary",
    title: "Waitlist · Styx Protocol",
    description:
      "Double opt-in, one reminder, and an unsubscribe link that deletes the record. Solana devnet, not externally audited.",
  },
};

export default function WaitlistPage() {
  return (
    <StyxShell>
      <WaitlistHero />
      <WaitlistBands />
    </StyxShell>
  );
}
