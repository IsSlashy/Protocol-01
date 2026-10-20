/**
 * Opening this page inside a phone wallet's own browser (founder 2026-10-20).
 *
 * WHY. Since 2026-10-02 (Spizz's PR) the site finds Phantom and Solflare only through the Wallet Standard, so a
 * "Connect Phantom" can no longer reach Backpack through window.phantom / window.solana. A phone browser has no
 * wallet extension at all, though: there, the way in is to open the page inside the wallet app, whose browser
 * registers the wallet through the same standard. These are the two wallets' documented "browse" links:
 *   https://phantom.app/ul/browse/<url>?ref=<ref>
 *   https://solflare.com/ul/v1/browse/<url>?ref=<ref>
 *
 * 🚨 ONLY THE ORIGIN AND THE PATH GO INTO THE LINK. The page's URL sits in the link's PATH, so the wallet's server
 * receives it with the user's IP address. A payment link keeps its payment after the "#" (/pay, /claim, /r) and a
 * query can carry anything, so neither is ever put in: a claim link opened this way would hand its secret to a third
 * party. The cost: on /pay, /claim and /r the wallet's browser opens the page without the payment, and the user
 * opens the link itself there (the gate says so).
 */

export interface WalletBrowseLink {
  name: "Phantom" | "Solflare";
  href: string;
}

/**
 * A phone or tablet browser: Android, iPhone, iPod, iPad, and an iPad that announces itself as a Mac (iPadOS 13 and
 * later) but has a touch screen. Desktop browsers get no deep link: they have extensions.
 */
export function isMobileBrowser(userAgent: string, maxTouchPoints = 0): boolean {
  if (/Android|iPhone|iPad|iPod/i.test(userAgent)) return true;
  return /Macintosh/i.test(userAgent) && maxTouchPoints > 1;
}

/** The browse links for this page, built from its origin and path only (never its query or fragment). */
export function walletBrowseLinks(origin: string, pathname: string): WalletBrowseLink[] {
  const page = encodeURIComponent(`${origin}${pathname}`);
  const ref = encodeURIComponent(origin);
  return [
    { name: "Phantom", href: `https://phantom.app/ul/browse/${page}?ref=${ref}` },
    { name: "Solflare", href: `https://solflare.com/ul/v1/browse/${page}?ref=${ref}` },
  ];
}
