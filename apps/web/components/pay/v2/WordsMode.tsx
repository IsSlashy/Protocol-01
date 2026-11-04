"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import type { Connection } from "@solana/web3.js";
import { Power } from "lucide-react";
import { WORDS_STORE_PREFIX, wordsSession, type WordsSession } from "@protocol-01/pool-core/easy";
import { useT } from "@/i18n";
import { browserTorEnv, torSignal } from "@/lib/net/torRoute";
import { wordsBalanceOnDevice } from "@/lib/v2/live/oneTimeFunding";
import type { PoolToken } from "@/lib/privacy/pool/denominatedPool";
import AppV2 from "./AppV2";
import { INPUT, LABEL, WARN } from "./parts";

const PayV2Live = dynamic(() => import("@/lib/v2/live/PayV2Live"), { ssr: false });

/**
 * Words mode (founder picks 2026-10-15: "use without a wallet" everywhere; on open with wiped storage a silent creation,
 * a clear warning under Tor that the balance does not survive closing without its 24 words, and a visible "restore with
 * my words"; wallet-2026-11-04). A user with only their 24 words receives, claims a link, pays and restores here.
 *
 * - Nothing on the device opens the balance without the words (pool-core easy.ts wordsSession): the session lives in
 *   this page's memory only, so a reload asks the words again.
 * - A browser that keeps no words-mode balance makes one silently on "Use without a wallet"; under Tor with nothing
 *   kept, at once, as the founder chose. Under Tor means a .onion page or the Tor Browser signal (lib/net/torRoute.ts
 *   torSignal), on either route: a Tor Browser whose .onion did not answer (route 1 through Tor) forgets its storage
 *   at closing all the same, so it gets the warning too.
 * - A browser that keeps one never makes a second one silently: it asks the words first, with "Start a new balance"
 *   one click away (a new balance there would hide the first, and its funds, behind words the user may not have noted).
 */
/** a .onion page or the Tor Browser signal, on either route (no probe: the storage rule is Tor Browser's, not the route's) */
export function underTor(): boolean {
  const env = browserTorEnv();
  return !!env && torSignal(env);
}

export function WordsGate({ onOpen }: { onOpen: (s: WordsSession) => void }) {
  const t = useT();
  const [kept, setKept] = useState<boolean | null>(null);
  const [tor] = useState(underTor);
  const [entry, setEntry] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [claim] = useState(() => typeof window !== "undefined" && /^#claim=/.test(window.location.hash));
  const opened = useRef(false);
  const open = (s: WordsSession) => {
    if (opened.current) return;
    opened.current = true;
    onOpen(s);
  };
  useEffect(() => {
    let gone = false;
    void wordsBalanceOnDevice(WORDS_STORE_PREFIX).then((k) => {
      if (gone) return;
      setKept(k);
      if (tor && !k) open(wordsSession());
    });
    return () => {
      gone = true;
    };
    // once per gate: the device and the route do not change while it shows
  }, []);

  function openTyped() {
    const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
    try {
      const s = wordsSession({ words });
      setText("");
      open(s);
    } catch {
      setError(t("v2.words.invalid"));
    }
  }

  if (kept === null) return null;
  return (
    <div className="space-y-2 pt-1" data-testid="v2-words-gate">
      <div className="flex items-center gap-3">
        <div className="h-px flex-1 bg-p01-border" />
        <span className="text-[11px] uppercase tracking-wider text-p01-text-muted">{t("v2.words.useWithout")}</span>
        <div className="h-px flex-1 bg-p01-border" />
      </div>
      {claim && (
        <p className="text-xs text-p01-cyan" data-testid="v2-words-claim">
          {t("v2.words.claimHint")}
        </p>
      )}
      {tor && <p className={WARN}>{t("v2.words.torWarning")}</p>}
      {entry ? (
        <div className="space-y-2" data-testid="v2-words-entry">
          <label className={LABEL} htmlFor="p01-v2-words-entry">
            {t("v2.words.label")}
          </label>
          <textarea
            id="p01-v2-words-entry"
            className={`${INPUT} h-24 font-mono`}
            value={text}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => (setText(e.target.value), setError(null))}
          />
          <p className="text-xs text-p01-text-dim">{t("v2.words.entryNote")}</p>
          {error && (
            <p className="text-xs text-p01-red" role="alert">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-primary px-4 py-2 text-sm" onClick={openTyped} disabled={!text.trim()}>
              {t("v2.words.openButton")}
            </button>
            <button type="button" className="btn-secondary px-4 py-2 text-sm" onClick={() => (setEntry(false), setText(""), setError(null))}>
              {t("v2.words.cancel")}
            </button>
          </div>
        </div>
      ) : kept ? (
        <>
          <p className="text-xs text-p01-text-muted" data-testid="v2-words-kept">
            {t("v2.words.keptHint")}
          </p>
          <button type="button" className="btn-secondary flex w-full items-center justify-center gap-2" onClick={() => setEntry(true)}>
            {t("v2.words.open")}
          </button>
          <button type="button" className="styx-app-link w-full text-center text-xs text-p01-text-muted hover:text-p01-cyan" onClick={() => open(wordsSession())} data-testid="v2-words-new">
            {t("v2.words.newBalance")}
          </button>
        </>
      ) : (
        <>
          <button type="button" className="btn-secondary flex w-full items-center justify-center gap-2" onClick={() => open(wordsSession())} data-testid="v2-words-new">
            {t("v2.words.useWithout")}
          </button>
          <p className="text-xs text-p01-text-dim">{t("v2.words.useWithoutNote")}</p>
          <button type="button" className="styx-app-link w-full text-center text-xs text-p01-text-muted hover:text-p01-cyan" onClick={() => setEntry(true)}>
            {t("v2.words.open")}
          </button>
        </>
      )}
    </div>
  );
}

/** The private balance of a words session: the v2 app with no wallet (no deposit from a wallet, no older pools). */
export function WordsApp(props: { session: WordsSession; connection: Connection; token: PoolToken; onClose: () => void; onSwitch?: (s: WordsSession) => void; onSendBusy?: (b: boolean) => void; onToolsBusy?: (b: boolean) => void; children?: ReactNode }) {
  const t = useT();
  const [tor] = useState(underTor);
  return (
    <div data-testid="v2-words-app">
      {tor && (
        <p className={`${WARN} mb-4`} data-testid="v2-words-tor">
          {t("v2.words.torWarning")}
        </p>
      )}
      <PayV2Live meta="" owner={null} connection={props.connection} signOne={null} words={props.session} onWords={props.onSwitch ?? null}>
        <AppV2
          meta=""
          owner={null}
          connection={props.connection}
          signOne={null}
          token={props.token}
          onSendBusy={props.onSendBusy}
          onToolsBusy={props.onToolsBusy}
          walletButton={
            <button onClick={props.onClose} className="styx-app-wallet" data-testid="v2-words-close">
              <Power className="h-3.5 w-3.5" aria-hidden="true" /> {t("v2.words.close")}
            </button>
          }
        />
      </PayV2Live>
      <p className="mt-4 text-xs text-p01-text-dim">{t("v2.words.reloadNote")}</p>
    </div>
  );
}
