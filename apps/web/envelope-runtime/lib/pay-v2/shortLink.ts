"use client";

import { useEffect, useRef, useState } from "react";
import { readShortLink } from "@protocol-01/pool-core/envelope/short-link";
import { usePayV2 } from "@/envelope-runtime/lib/pay-v2/wire";
import type { ShortLinkKindView } from "@/envelope-runtime/lib/pay-v2/core";
import { openShortLinkHere } from "@/lib/net/shortLinkRead";

/**
 * Founder 2026-10-16: the short link (https://<site>/r#<secret>) of a request, a Styx address or a claim link, once the
 * core made it (StyxWalletView.shortLink); null until then, and when none could be made: the screen shows the full
 * link meanwhile, and keeps "Copy the full link" beside the short one. `make` (verify3 F16, a Styx address only) may
 * put it; verify3 F19: no screen passes it here (an effect runs on mount, rerender and view change): a Styx address's
 * short link is put only inside a click handler, through copyWhenReady.
 */
export function useShortLink(kind: ShortLinkKindView, text: string | null | undefined, o: { make?: boolean } = {}): string | null {
  const { wallet } = usePayV2();
  const [made, setMade] = useState<{ key: string; url: string | null } | null>(null);
  const key = text ? `${kind}:${text}` : "";
  const make = o.make;
  useEffect(() => {
    if (!text || !wallet?.shortLink) return;
    let live = true;
    // verify3 F16: a null answer blanks it too (a stale address link gives way to the full one)
    (make === undefined ? wallet.shortLink(kind, text) : wallet.shortLink(kind, text, { make })).then(
      (url) => live && setMade({ key, url }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [wallet, kind, text, key, make]);
  return made && made.key === key ? made.url : null;
}

/**
 * verify3 F19: copies a text a click is still making (a short link being put): the clipboard gets the promise where the
 * browser takes one, so the put's wait does not lose the click; elsewhere the text once made.
 */
export async function copyWhenReady(text: Promise<string>): Promise<void> {
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((x) => new Blob([x], { type: "text/plain" })) })]);
      return;
    } catch {
      // this browser takes no promise in a ClipboardItem: the text itself below
    }
  }
  await navigator.clipboard?.writeText(await text);
}

/**
 * A short link pasted in a field (https://<any site>/r#<secret>): opened here, sealed, then `onOpen` gets the long
 * link's text it holds ("request=...", "address=..." or "styx-claim:..."), so Send and Claim take a short link as
 * they take a long one. Anything else pasted sends nothing.
 */
export function useShortLinkPaste(text: string, onOpen: (payload: string) => void): void {
  const cb = useRef(onOpen);
  cb.current = onOpen;
  useEffect(() => {
    const t = text.trim();
    const s = /^https?:\/\//i.test(t) ? readShortLink(t) : null;
    if (!s) return;
    let live = true;
    void openShortLinkHere(s).then((r) => live && "payload" in r && cb.current(r.payload), () => undefined);
    return () => {
      live = false;
    };
  }, [text]);
}
