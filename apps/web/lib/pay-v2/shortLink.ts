"use client";

import { useEffect, useRef, useState } from "react";
import { readShortLink } from "@protocol-01/pool-core/short-link";
import { usePayV2 } from "./wire";
import type { ShortLinkKindView } from "./core";
import { openShortLinkHere } from "@/lib/net/shortLinkRead";

/**
 * Founder 2026-10-16: the short link (https://<site>/r#<secret>) of a request, a Styx address or a claim link, once the
 * core made it (StyxWalletView.shortLink); null until then, and when none could be made: the screen shows the full
 * link meanwhile, and keeps "Copy the full link" beside the short one. The answer is kept per text, so a new view of
 * the same wallet does not blank a short link already shown.
 */
export function useShortLink(kind: ShortLinkKindView, text: string | null | undefined): string | null {
  const { wallet } = usePayV2();
  const [made, setMade] = useState<{ key: string; url: string | null } | null>(null);
  const key = text ? `${kind}:${text}` : "";
  useEffect(() => {
    if (!text || !wallet?.shortLink) return;
    let live = true;
    wallet.shortLink(kind, text).then(
      (url) => live && setMade((m) => (url || m?.key !== key ? { key, url } : m)),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [wallet, kind, text, key]);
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
