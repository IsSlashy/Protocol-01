"use client";

import { useEffect, useRef, useState } from "react";
import { readShortLink } from "@protocol-01/pool-core/short-link";
import { usePayV2 } from "./wire";
import type { ShortLinkKindView } from "./core";
import { openShortLinkHere } from "@/lib/net/shortLinkRead";

/**
 * Founder 2026-10-16: the short link (https://<site>/r#<secret>) of a request, a Styx address or a claim link, once the
 * core made it (StyxWalletView.shortLink); null until then, and when none could be made: the screen shows the full
 * link meanwhile, and keeps "Copy the full link" beside the short one. `make` (verify3 F16, a Styx address only): the
 * screen is a user action (Receive opened), so a missing or stale address link may be put; without it, never.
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
