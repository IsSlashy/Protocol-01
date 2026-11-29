"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { Keypair, Transaction } from "@solana/web3.js";
import { Buffer } from "buffer";
import nacl from "tweetnacl";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { KeyRound, Loader2, Wallet, ShieldQuestion, Power } from "lucide-react";
import clsx from "clsx";
import {
  ALL_ASSETS,
  getAdapter,
  setSolanaSignerRuntime,
  clearStealthSessions,
} from "@/lib/privacy/chains";
import type { Asset, ChainId, DerivedIdentity } from "@/lib/privacy/chains/types";
import type { PoolToken } from "@/lib/privacy/pool/denominatedPool";
import { buildDerivationMessage } from "@/lib/privacy/message";
import { initStealthWorker } from "@/lib/privacy/workerClient";
import { readRouteBase } from "@/lib/net/readRoute";
import ChainCoinSelector from "./ChainCoinSelector";
import SendForm from "./SendForm";
import ReceivePanel from "./ReceivePanel";
import PoolPanel from "./PoolPanel";
import SubscribePanel from "@/components/pay/SubscribePanel";
import SubscriptionsPanel from "@/components/pay/SubscriptionsPanel";
import AppV2 from "@/components/pay/v2/AppV2";
import PayIntentNote from "@/components/pay/v2/PayIntentNote";
import { WordsApp, WordsGate } from "@/components/pay/v2/WordsMode";
import type { WordsSession } from "@protocol-01/pool-core/easy";
import dynamic from "next/dynamic";
// The real client core (wasm prover, vault, relayer, mirror) loads only with the v2 switch on, in the browser.
const PayV2Live = dynamic(() => import("@/lib/v2/live/PayV2Live"), { ssr: false });
import { isStyxV2 } from "@/lib/pay-v2/switch";
import { isMobileBrowser, walletBrowseLinks, type WalletBrowseLink } from "@/lib/pay/walletDeepLinks";
import { localKeyFromSignature, unlockMessage } from "@protocol-01/pool-core/local-key";
import P01ConnectModal from "./P01ConnectModal";
import Stepper from "./Stepper";
import { truncate } from "./util";
import { useT } from "@/i18n";
import { useSceneHold } from "@/app/_styx/scene/useSceneHold";
import "./styx-app.css";

/**
 * Solana-only as of 2026-08-04.
 *
 * The Starknet wiring that used to live in this file — `configureStarknet`, the
 * `isStarknetConfigured` gate, `deriveStarknetIdentity`, the ArgentX/Braavos
 * connect card and the per-chain `snWallet` state — was removed because
 * `ALL_ASSETS` no longer contains a Starknet asset, so none of it was reachable:
 * `asset.chainId` can only be `'solana'`. It is NOT a deletion of the Starknet
 * work. `starknetAdapter`, the asset constants and the e2e tests all still exist
 * in @protocol-01/pay-core; the reason for the retirement and the exact steps to
 * undo it are recorded at the top of packages/pay-core/src/assets.ts. Restore
 * this wiring in the same commit that moves those assets back into ALL_ASSETS.
 */
const CHAIN_TAG = "solana:devnet";
const firstLive = ALL_ASSETS.find((a) => a.status === "live") ?? ALL_ASSETS[0];
/** v2 switch on (founder 2026-10-04): the app runs on SOL only, no asset choice. */
const solAsset = ALL_ASSETS.find((a) => a.symbol === "SOL" && a.chainId === "solana") ?? firstLive;

// "subs" is the read side of "subscribe": the vaults this browser already
// opened, their standing and their detail. It is its own tab because reviewing
// what you pay for and buying something new are different activities (mobile
// separates them the same way), and the Subscribe tab is already dense.
type Tab = "send" | "receive" | "pool" | "subscribe" | "subs";

/**
 * What each tab is CALLED, as opposed to what its state key is.
 *
 * The bar used to render `{t}` under `capitalize`, so the five buttons read
 * "Send Receive Pool Subscribe Subs" — two of which are not words a person
 * uses. "Pool" is the implementation (a fixed-denomination set of notes); what
 * the tab lets you do is put value in and take it out, which the app has always
 * called shielding, on the success line ("Sealed a 1 SOL note") and in the
 * landing copy. "Subs" is an abbreviation of a state key that happened to reach
 * the screen.
 *
 * The keys themselves are untouched: they are matched in six places in this
 * file and in the busy-tab map, and renaming a state key to fix a label is how
 * a tab silently stops being restorable.
 */
const TAB_LABEL_KEY: Record<Tab, string> = {
  send: "pay.tabs.send",
  receive: "pay.tabs.receive",
  pool: "pay.tabs.pool",
  subscribe: "pay.tabs.subscribe",
  subs: "pay.tabs.subs",
};

export default function PayApp() {
  /* Every visible string in this file used to be English written into the JSX,
     on a site that serves French by country. They live in i18n as `pay.*` now;
     see the block header in i18n/en.ts for why. `t()` takes a dotted key and
     has no interpolation, so the two strings with a name in them substitute at
     the call site. */
  const t = useT();
  const {
    publicKey,
    connected,
    signMessage,
    signTransaction,
    signAllTransactions,
    disconnect,
    wallets,
    select,
  } = useWallet();

  /**
   * The P01 extension, if it announced itself to this page.
   *
   * It registers through the Wallet Standard exactly as Phantom does, so the
   * adapter finds it with no configuration. Surfacing it as its OWN button
   * matters: routing the product's wallet through the generic "Connect wallet"
   * modal costs a fold, a modal and a pick — three actions to reach the wallet
   * this app is built around, and one to reach a competitor's.
   *
   * `undefined` when the extension is absent, which is the common case: the
   * button simply does not render, rather than offering something that cannot
   * work.
   */
  const p01Extension = useMemo(
    () =>
      wallets.find(
        (w) =>
          /protocol\s*01/i.test(w.adapter.name) &&
          (w.readyState === "Installed" || w.readyState === "Loadable"),
      ),
    [wallets],
  );

  /**
   * The other wallets this browser actually has — Phantom, Solflare, whatever
   * announced itself through the Wallet Standard.
   *
   * ⚠️ `Installed` ONLY, deliberately narrower than the P01 test above. That one
   * accepts `Loadable` because the product's own extension is worth offering
   * even when the adapter is not certain it is there. A competitor's wallet is
   * not: a button that opens a download page reads as a broken connect, and
   * this list exists to get a buyer in, not to advertise.
   */
  const externalWallets = useMemo(
    () =>
      wallets.filter(
        (w) => !/protocol\s*01/i.test(w.adapter.name) && w.readyState === "Installed",
      ),
    [wallets],
  );

  /**
   * 🚨 WHICH WALLETS EXIST IS NOT KNOWN UNTIL THE BROWSER SAYS SO, AND THIS
   * SCREEN RENDERED AS IF IT WERE.
   *
   * `readyState` is a Wallet Standard value that only exists in a browser. On
   * the server every adapter is absent, so `p01Extension` is undefined and
   * `externalWallets` is empty, and the connect card server-rendered the "the
   * P01 extension is not installed" notice. On a client that has Phantom, the
   * registry answers synchronously and the very same card renders the divider
   * and a Connect Phantom button instead. React saw two different trees and
   * logged a hydration mismatch — reported from the running app, and pre-dating
   * this file's translation (the branches themselves are untouched).
   *
   * ⛔ THE FIX IS NOT TO GUESS ON THE SERVER. There is no honest default: "no
   * wallet" is wrong for anyone who has one, and "some wallet" is wrong for
   * everyone else, and the second is worse because it advertises a button that
   * cannot work. So the three wallet-dependent blocks below render nothing at
   * all until the browser has answered, and the rest of the card — the title,
   * the one-line lede, the cost disclosure — renders on the server as before.
   * What a visitor sees is the card, then its buttons a frame later.
   */
  const [walletsKnown, setWalletsKnown] = useState(false);
  useEffect(() => setWalletsKnown(true), []);
  // On a phone browser with no wallet in it: links that open this page inside Phantom or Solflare (founder
  // 2026-10-20; lib/pay/walletDeepLinks.ts says why only the origin and the path go into them). Read once the browser
  // has answered, like the wallets, so the server render and the first client render agree.
  const [mobileLinks, setMobileLinks] = useState<WalletBrowseLink[] | null>(null);
  useEffect(() => {
    if (isMobileBrowser(navigator.userAgent, navigator.maxTouchPoints)) {
      setMobileLinks(walletBrowseLinks(window.location.origin, window.location.pathname));
    }
  }, []);
  // A browser that ran an older build still holds the list of wallet addresses
  // that version wrote (item 17). Deleting it on mount, not on the next derive,
  // is what stops it outliving the app in a profile nobody derives in again.
  useEffect(() => {
    try {
      window.localStorage.removeItem("p01_deterministic_signer_v1");
    } catch {
      // Private mode or a blocked store: nothing was readable to begin with.
    }
  }, []);
  const { connection } = useConnection();

  const [asset, setAsset] = useState<Asset>(isStyxV2() ? solAsset : firstLive);
  const [identities, setIdentities] = useState<Partial<Record<ChainId, DerivedIdentity>>>({});
  const [deriving, setDeriving] = useState(false);
  const [deriveError, setDeriveError] = useState<string | null>(null);
  /**
   * THE APP OPENS ON SHIELD, NOT ON SEND.
   *
   * A first-time user has no notes, so the Send tab's first sentence to them
   * was "Nothing to send yet. Open the Shield tab and shield one first" — a
   * landing screen whose only content is an instruction to go somewhere else.
   * Shielding IS the first thing to do: nothing can be sent, subscribed with or
   * withdrawn until a note exists.
   *
   * Solana only. Every other chain renders just send and receive (the pool
   * exists on Solana alone), so `pool` would select a tab that is not in the
   * bar and nothing would render. The effect below moves off it if the asset
   * changes to one of those.
   */
  const [tab, setTab] = useState<Tab>("pool");

  // Tabs the user has opened this session. A visited panel is never unmounted
  // again, only hidden (see the keep-alive render below): switching tabs
  // mid-shield used to unmount the panel WITH its progress bar, so on screen a
  // multi-minute operation with ~1 SOL in proof buffers simply vanished, and a
  // user who believed it dead would start a second one, the exact mechanism
  // behind this project's orphaned buffers. Hidden-not-unmounted keeps the
  // operation, its progress and its busy reporting alive off-screen.
  const [visited, setVisited] = useState<ReadonlySet<Tab>>(() => new Set<Tab>(["pool"]));
  useEffect(() => {
    setVisited((prev) => (prev.has(tab) ? prev : new Set([...prev, tab])));
  }, [tab]);

  // P01 mobile wallet (paired via QR), or a buyer key created on this device.
  const [p01Keypair, setP01Keypair] = useState<Keypair | null>(null);
  const [showP01, setShowP01] = useState(false);

  // ── The device buyer key ────────────────────────────────────────────────
  //
  // 🚨 THIS USED TO LIVE FOR EXACTLY AS LONG AS THE TAB, and the app sealed
  // paid notes to it anyway. MEASURED 2026-08-17/18: three reloads, three
  // orphaned identities, three spent single-use claim codes. The issuance
  // route's re-seal branch of the time — same leaf, same recipient — could
  // never fire, because the recipient address never survived long enough to
  // ask twice. The route now replays the stored reply to a same-code retry,
  // sealed to the first address (`__tests__/api/issue-note.node.test.ts`
  // "the same code, retried"), so the key still has to outlive the tab.
  //
  // `keyIsDevice` distinguishes a key this browser created and stored from a
  // phone paired over QR: only the first is ours to persist, back up or forget.
  const [keyIsDevice, setKeyIsDevice] = useState(false);
  const [keyBackedUp, setKeyBackedUp] = useState(false);

  // The device-key rehydrate that used to run here is gone with the paths that
  // created one. Keeping it would silently re-adopt a stored key on mount, so
  // the extension button — the only way in now — would never be reached.
  // `lib/pay/buyerKey.ts` is untouched and still tested: a stored key remains
  // readable, which is what a migration will need.

  // Which tabs have an operation in flight, fed by the panels' onBusyChange.
  // The tab bar stays CLICKABLE during an operation on purpose: locking a user
  // out of navigation for several minutes is aggressive, and the worker keeps
  // running either way. What must not happen is the operation looking vanished
  // after a tab switch: during those minutes roughly 1 SOL sits in proof
  // buffers, and a user who believes it died starts a second one and locks a
  // second float (the exact mechanism behind this project's orphaned buffers).
  // So the busy tab keeps a pulsing dot, making the way back unmissable.
  const [busyTabs, setBusyTabs] = useState<Partial<Record<Tab, boolean>>>({});
  const setTabBusy = useCallback((t: Tab, busy: boolean) => {
    setBusyTabs((prev) => (!!prev[t] === busy ? prev : { ...prev, [t]: busy }));
  }, []);
  // Stable identities: the panels run their onBusyChange inside an effect, so
  // a new function every render would churn that effect on every keystroke.
  const onPoolBusy = useCallback((b: boolean) => setTabBusy("pool", b), [setTabBusy]);
  const onSubscribeBusy = useCallback((b: boolean) => setTabBusy("subscribe", b), [setTabBusy]);
  const onSendBusy = useCallback((b: boolean) => setTabBusy("send", b), [setTabBusy]);
  const onReceiveBusy = useCallback((b: boolean) => setTabBusy("receive", b), [setTabBusy]);
  // UI only, and read-only: while any tab has an operation in flight, the
  // page's animated ground (the landing's scene, the /app river) holds on its
  // last frame, so it never competes with a proof for a core or the GPU. It
  // publishes the flag above and nothing reads back (app/_styx/scene/busy.ts).
  useSceneHold(Object.values(busyTabs).some(Boolean));

  // Always "solana" today — ALL_ASSETS is Solana-only (see the note above).
  // Kept as a variable, not inlined, so restoring a second chain is mechanical.
  const chain: ChainId = asset.chainId;

  /**
   * Pool, subscribe and subs exist on Solana alone (they all drive the
   * denominated pool). Selecting a non-Solana asset while one of them is open
   * would leave the bar showing send/receive and the body showing nothing, so
   * the selection falls back to the tab every chain has.
   */
  useEffect(() => {
    if (chain === "solana") return;
    setTab((t) => (t === "send" || t === "receive" ? t : "send"));
  }, [chain]);
  const identity = identities[chain] ?? null;
  const adapter = useMemo(() => getAdapter(chain), [chain]);

  // ── Unified Solana wallet (Phantom/adapter OR paired P01 keypair) ─────────
  const solPub = p01Keypair ? p01Keypair.publicKey : publicKey;
  const solConnected = !!p01Keypair || connected;
  const solLabel = p01Keypair
    ? `P01 ${truncate(p01Keypair.publicKey.toBase58(), 4, 4)}`
    : publicKey
      ? truncate(publicKey.toBase58(), 4, 4)
      : "";
  /**
   * Whether the thing that will sign is OURS: the in-page keypair, or the P01
   * extension. Ours are deterministic by construction (`nacl.sign.detached`
   * here, detached ed25519 in the extension), so they are asked once; anything
   * else is asked twice, every first time, and the card below says so.
   */
  const ownSigner =
    !!p01Keypair ||
    (!!p01Extension &&
      wallets.some((w) => w.adapter.connected && /protocol\s*01/i.test(w.adapter.name)));

  // Boot the stealth Web Worker (secret holder) and point it at our RPC. With the v2 switch on (point 86) that is our
  // site's read route (the .onion's under Tor), and the worker builds the same sealed route for its own reads.
  useEffect(() => {
    initStealthWorker({ rpcUrl: connection.rpcEndpoint, cluster: "devnet", routedReads: readRouteBase(connection.rpcEndpoint) !== null });
  }, [connection.rpcEndpoint]);

  // Expose the active Solana wallet to the (secret-free) adapter so it can
  // sign + submit the unsigned transactions the worker builds. deriveMeta now
  // REQUIRES a bound signer runtime (sessions are wallet-bound at birth), so
  // the runtime is set whenever a wallet pubkey exists — even for wallets that
  // cannot sign transactions. Those can still derive/scan/claim; only
  // signAndSubmit (sends/registration) fails, honestly, at call time.
  useEffect(() => {
    if (!solPub) {
      setSolanaSignerRuntime(null);
      return;
    }
    const signAll = p01Keypair
      ? async (txs: Transaction[]) => {
          txs.forEach((tx) => tx.partialSign(p01Keypair));
          return txs;
        }
      : signAllTransactions;
    setSolanaSignerRuntime({
      senderPubkey: solPub.toBase58(),
      async signAndSubmit(transactionsB64, ctx) {
        if (!signAll) {
          throw new Error(t("pay.errors.cannotSignTx"));
        }
        const txs = transactionsB64.map((b64) => Transaction.from(Buffer.from(b64, "base64")));
        const signed = await signAll(txs);
        // Submit in order: announcement init, KEM chunks, and LAST the funds
        // transfer. Any failure before the last tx aborts the whole send with
        // no funds moved (worst case: announcement rent).
        let signature = "";
        for (const tx of signed) {
          signature = await connection.sendRawTransaction(tx.serialize());
          const conf = await connection.confirmTransaction(
            { signature, blockhash: ctx.blockhash, lastValidBlockHeight: ctx.lastValidBlockHeight },
            "confirmed"
          );
          if (conf.value.err) {
            throw new Error(`Transaction failed on-chain: ${JSON.stringify(conf.value.err)}`);
          }
        }
        return signature;
      },
    });
    return () => setSolanaSignerRuntime(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p01Keypair, publicKey, signAllTransactions, connection]);

  // A derived identity belongs to ONE wallet — drop it (and the worker's
  // secret sessions) whenever that chain's wallet disconnects or switches.
  const solWalletKey = solPub ? solPub.toBase58() : null;
  // The unlock message seals the device's private balance. Its derived key belongs to one connected account.
  const [unlockedV2, setUnlockedV2] = useState<{ owner: string; key: Uint8Array } | null>(null);
  const [v2Signing, setV2Signing] = useState(false);
  // the wallet the Solana identity was derived for (privacy-2026-11 fix 11): v1Identity never hands out another's
  const identityWallet = useRef<string | null>(null);
  useEffect(() => {
    setIdentities((prev) => {
      if (!prev.solana) return prev;
      void clearStealthSessions();
      const { solana: _dropped, ...rest } = prev;
      return rest;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [solWalletKey]);

  // Single-transaction signer for the pool shield's pre-fund — the ONLY thing
  // the user's wallet signs in a shield. The paired P01 keypair signs locally;
  // a watch-only wallet has no signer and the panel says so instead of failing
  // halfway through.
  const signSolanaTx = useMemo(() => {
    if (p01Keypair) {
      return async (tx: Transaction) => {
        tx.partialSign(p01Keypair);
        return tx;
      };
    }
    return signTransaction ?? null;
  }, [p01Keypair, signTransaction]);
  // several v2 door deposits under one wallet approval (founder 2026-10-04 point 22)
  const signSolanaTxs = useMemo(() => {
    if (p01Keypair) {
      return async (txs: Transaction[]) => {
        txs.forEach((tx) => tx.partialSign(p01Keypair));
        return txs;
      };
    }
    return signAllTransactions ?? null;
  }, [p01Keypair, signAllTransactions]);

  const chainConnected = solConnected;
  // words mode (founder picks 2026-10-15; wallet-2026-11-04): a private balance opened with the 24 words, no wallet;
  // the session lives in this page's memory only
  const [wordsBalance, setWordsBalance] = useState<WordsSession | null>(null);
  const inWords = !chainConnected && !!wordsBalance && isStyxV2();
  // the v2 private balance (founder 2026-10-04 point 21): Solana only, like the pools; every other chain keeps the classic
  // send and receive. privacy-2026-11 fix 11 (plan review P7): it opens with its own signature alone (unlockMessage);
  // the v1 identity ("Sign to create your keys") is asked only for the older pools, when the user asks
  const v2Route = isStyxV2() && chain === "solana" && !!solPub;
  const v2Owner = chainConnected && v2Route && (!keyIsDevice || keyBackedUp) ? solWalletKey : null;
  const v2LocalKey = unlockedV2 && unlockedV2.owner === v2Owner ? unlockedV2.key : null;
  const step: 0 | 1 | 2 = inWords ? 2 : !chainConnected ? 0 : v2Route ? (v2LocalKey ? 2 : 1) : !identity ? 1 : 2;

  /**
   * Signers shown to be deterministic — recorded as a label derived from the
   * SIGNATURE, never as the wallet's address.
   *
   * 🚨 WHY NOT THE ADDRESS (web sweep 4 round 1, item 17). The previous version
   * of this kept `[pubkey, pubkey, …]` in clear and never pruned it, so one
   * storage dump named every Phantom, Solflare or Ledger that had ever derived
   * in this browser profile — and with it the wallet behind the opaque store
   * label, the pending index and the history rows stored beside it, which is
   * exactly the property `lib/privacy/sealedStore.ts` claims ("possession of a
   * storage dump no longer names the wallet"). Hashing the address would not
   * have helped: the set of addresses worth guessing is published on chain, so
   * a dump holder simply tests them.
   *
   * The label is `sha256("P01:signer-pass:v1" || signature)`, truncated. It can
   * only be computed by whoever can produce the signature, so the dump holder
   * learns nothing from it, while THIS browser recomputes it on the next visit
   * from the first signature and skips the second prompt as before
   * (`__tests__/components/PayAppSignerPass.test.tsx`).
   *
   * The cost of the change is that the answer is not known before the first
   * signature, so the card above no longer promises one prompt to a remembered
   * wallet — it promises two, and asks once. Over-promising a prompt is the safe
   * direction; the opposite reads as a trap.
   *
   * Only PASSES are recorded. A wallet that failed is refused every time it
   * tries, because the cost of that mistake is notes that cannot be found next
   * session and the cost of re-asking is one popup.
   */
  const SIGNER_PASS_KEY = "p01_signer_pass_v2";
  /** The list of addresses the version before this one wrote. Deleted on sight,
   *  on every mount, so an existing browser stops carrying it. */
  const SIGNER_PASS_LEGACY_KEY = "p01_deterministic_signer_v1";

  function signerPassLabel(sig: Uint8Array): string {
    const tag = utf8ToBytes("P01:signer-pass:v1");
    const buf = new Uint8Array(tag.length + sig.length);
    buf.set(tag, 0);
    buf.set(sig, tag.length);
    return bytesToHex(sha256(buf)).slice(0, 32);
  }

  function deterministicSignerVerified(label: string): boolean {
    try {
      const raw = window.localStorage.getItem(SIGNER_PASS_KEY);
      return raw ? (JSON.parse(raw) as string[]).includes(label) : false;
    } catch {
      // Unreadable or private mode: re-ask. The cache is an optimisation, and
      // the safe direction when it is unavailable is to perform the check.
      return false;
    }
  }

  function rememberDeterministicSigner(label: string): void {
    try {
      const raw = window.localStorage.getItem(SIGNER_PASS_KEY);
      const list = raw ? (JSON.parse(raw) as string[]) : [];
      if (!list.includes(label)) list.push(label);
      window.localStorage.setItem(SIGNER_PASS_KEY, JSON.stringify(list));
    } catch {
      // Quota or private mode. The check simply runs again next time.
    }
  }

  /** the v1 identity of the connected wallet; returns its meta (null when it was not given) */
  async function deriveSolana(): Promise<string | null> {
    const doSign = p01Keypair
      ? async (m: Uint8Array) => nacl.sign.detached(m, p01Keypair.secretKey)
      : signMessage;
    if (!solPub || !doSign) {
      setDeriveError(t("pay.errors.cannotSignMsg"));
      return null;
    }
    setDeriveError(null);
    setDeriving(true);
    try {
      const message = buildDerivationMessage({
        walletPubkey: solPub.toBase58(),
        origin: typeof window !== "undefined" ? window.location.origin : "",
        chainTag: CHAIN_TAG,
      });
      const encoded = new TextEncoder().encode(message);
      // Sign twice and compare: Ed25519 signMessage must be deterministic, or
      // the derived keys would be unrecoverable next session (Ledger may add
      // entropy). The P01 path signs locally and is always deterministic.
      //
      // ⚠️ TWO PROMPTS, AND THE SECOND ONE HAS TO WAIT FOR THE FIRST TO SETTLE.
      // Chaining the calls with nothing between them asks the wallet extension
      // to open a second popup in the same tick the first one is tearing down,
      // and a wallet that serialises its requests can leave that second popup
      // rendered but inert — "loading forever, cannot press confirm", with a
      // request stuck in its queue that survives a page reload.
      //
      // A yield to the macrotask queue is the whole fix. It changes NOTHING
      // about the check: still two independent signatures, still compared byte
      // for byte, still refused if they differ. It only stops the second
      // request racing the first one's teardown.
      // ⚠️ AND IT IS ASKED ONCE PER WALLET, NOT ONCE PER SESSION.
      //
      // Determinism is a property of the WALLET, not of the session: a signer
      // that returned the same bytes twice will do so again, and one that did
      // not is refused and never gets a cached verdict. So re-prompting on
      // every visit repays a check that can only produce the answer it already
      // produced, and it is the prompt people get stuck on — a second popup
      // opening while the first tears down is what leaves an extension showing
      // "loading" with confirm inert.
      //
      // Only a PASS is remembered, keyed by pubkey. A failure caches nothing,
      // so a non-deterministic wallet is refused every single time.
      //
      // What this does not do is make a wallet swap safe: if the same pubkey is
      // later driven by a signer that produces different bytes, the derived
      // seed differs and the notes are simply not found. That is already the
      // failure on every session after the first, cache or no cache — this
      // moves nothing about it.
      // ⚠️ OUR OWN SIGNERS SKIP THE SECOND PROMPT, and only ours.
      //
      // The check exists because a third-party wallet may sign the same bytes
      // two different ways, and a seed derived from a randomised signature is
      // notes nobody can find next session. It is not a question about ed25519
      // — it is a question about whose implementation is on the other end.
      //
      // For the in-page keypair we ARE the implementation: `doSign` is
      // `nacl.sign.detached` a few lines up. For the P01 extension it is our
      // extension, signing detached ed25519, deterministic by RFC 8032.
      //
      // Asking anyway costs more than a popup here. MEASURED 2026-08-18: the
      // extension's background keeps a single `currentApproval` in
      // chrome.storage.session, so the second request killed the first's
      // message channel and derivation failed with "A listener indicated an
      // asynchronous response by returning true, but the message channel
      // closed before a response was received" — a wallet that works, refused
      // by a check about wallets that do not.
      //
      // ⛔ Third-party wallets are unchanged. They are still asked twice.
      const sig = await doSign(encoded);
      // The pass is keyed by the signature, so the cache can only be consulted
      // once the first signature is in hand (see `signerPassLabel`).
      const passLabel = signerPassLabel(sig);
      const alreadyVerified = ownSigner || deterministicSignerVerified(passLabel);
      if (!alreadyVerified) {
        await new Promise((r) => setTimeout(r, 250));
        let sig2: Uint8Array;
        try {
          sig2 = await doSign(encoded);
        } catch (e) {
          // Wipe the first signature before surfacing: it is the root secret,
          // and an early return here used to leave it in memory.
          sig.fill(0);
          throw new Error(
            t("pay.errors.secondPromptAbandoned") +
              ` (${(e as Error).message || 'rejected'})`,
          );
        }
        const deterministic = sig.length === sig2.length && sig.every((b, i) => b === sig2[i]);
        sig2.fill(0);
        if (!deterministic) {
          sig.fill(0);
          throw new Error(
            t("pay.errors.notDeterministic")
          );
        }
        rememberDeterministicSigner(passLabel);
      }
      const derived = await adapter.deriveMeta(sig);
      // The signature IS the root secret — wipe the main-thread copy once the
      // worker holds the derived keys.
      sig.fill(0);
      setIdentities((prev) => ({ ...prev, solana: derived }));
      identityWallet.current = solPub.toBase58();
      // privacy-2026-11 fix 11: the private balance no longer follows this signature; it opens with its own
      return derived.meta;
    } catch (e) {
      setDeriveError((e as Error).message || "Signature rejected.");
      return null;
    } finally {
      setDeriving(false);
    }
  }

  /**
   * privacy-2026-11 fix 11 (plan review P7): the v1 identity for the older pools only ("Look for my old v1 funds", the
   * tools of the older pools under Advanced): the one already given for this wallet, else its signature, asked now.
   */
  async function v1Identity(): Promise<string | null> {
    const have = identities.solana;
    if (have && solPub && identityWallet.current === solPub.toBase58()) return have.meta;
    return deriveSolana();
  }

  /** The private balance's own signature (decision 80): unlockMessage, which says it moves no funds. */
  const signV2Message = useCallback(async (): Promise<Uint8Array | null> => {
    const doSign = p01Keypair ? async (m: Uint8Array) => nacl.sign.detached(m, p01Keypair.secretKey) : signMessage;
    if (!solWalletKey || !doSign) return null;
    const sig = await doSign(new TextEncoder().encode(unlockMessage({ domain: window.location.origin, address: solWalletKey })));
    const k = localKeyFromSignature(sig, solWalletKey);
    sig.fill(0);
    return k;
  }, [p01Keypair, signMessage, solWalletKey]);

  const canSignV2 = !!(p01Keypair || signMessage);
  const currentSigner = useRef(signV2Message);
  useEffect(() => { currentSigner.current = signV2Message; }, [signV2Message]);
  const retryUnlock = useRef<(() => Promise<boolean>) | null>(null);
  useEffect(() => {
    setUnlockedV2(null);
    setV2Signing(false);
    if (!v2Owner || !canSignV2) return;

    let active = true;
    let pending: Promise<boolean> | null = null;
    const open = (): Promise<boolean> => {
      if (pending) return pending;
      setV2Signing(true);
      pending = currentSigner.current().then((key) => {
        if (!active || !key) return false;
        setUnlockedV2({ owner: v2Owner, key });
        return true;
      }).catch(() => false).then((opened) => {
        // Keep a successful opening for this connection. A refusal can be retried by clicking the card.
        if (!opened) pending = null;
        if (active) setV2Signing(false);
        return opened;
      });
      return pending;
    };
    retryUnlock.current = open;
    // Strict Mode can tear down the first effect on mount. Only a live connection should open a wallet prompt.
    queueMicrotask(() => { if (active) void open(); });
    return () => {
      active = false;
      retryUnlock.current = null;
    };
  }, [v2Owner, canSignV2]);
  const openV2Balance = useCallback(() => retryUnlock.current?.() ?? Promise.resolve(false), []);

  /**
   * Before the v2 private balance shows its 24 words: the connected wallet signs the private balance's message again,
   * and the key it gives must be the one in memory (the person at the screen holds this wallet). It sends nothing.
   */
  const confirmV2Wallet = useCallback(async (): Promise<boolean> => {
    if (!v2LocalKey) return false;
    const k = await signV2Message();
    return !!k && k.length === v2LocalKey.length && k.every((x, i) => x === v2LocalKey[i]);
  }, [signV2Message, v2LocalKey]);

  function reset() {
    setUnlockedV2(null);
    setIdentities({});
    void clearStealthSessions();
    // ⚠️ A DEVICE KEY IS NOT DROPPED HERE, and that is deliberate.
    //
    // `reset()` is reached from the identity chip and from the stale-worker
    // notice, whose whole cure is "reconnect and derive again". Forgetting a
    // stored buyer key on that path would destroy every subscription bought
    // under it — the license key is recomputed from the note's secret, so
    // there is nothing to look up afterwards. A paired phone keypair is a
    // different thing: it lives elsewhere, so zeroing our copy loses nothing.
    if (!keyIsDevice) {
      p01Keypair?.secretKey.fill(0);
      setP01Keypair(null);
    } else {
      // ⚠️ LEAVE THE SESSION, KEEP THE KEY. Two different things, and the
      // first version of this conflated them by doing neither: a device key
      // survived `reset()` on purpose, so `chainConnected` stayed true and the
      // screen sat on "Sign to derive keys" with no way out at all. Measured
      // by a user, immediately.
      //
      // Storage is untouched, so the identity is resumable from the connect
      // screen and nothing bought under it is lost.
      setP01Keypair(null);
      setKeyIsDevice(false);
      setKeyBackedUp(false);
    }
    void disconnect();
  }

  const destination = solPub ? solPub.toBase58() : "";

  // The catalog is already the product surface: retirements are declared in
  // packages/pay-core/src/assets.ts, not filtered here. There is no longer a
  // runtime gate to apply on top of it.
  const selectorAssets = ALL_ASSETS;

  // The pool and subscribe tabs both drive a denominated pool, so they take the
  // same token as the header selector. USDC_POOLS_V3 has real devnet pools.
  const poolToken: PoolToken = asset.symbol === "USDC" ? "USDC" : "SOL";

  // Widens past `md` on large screens. While this was max-w-md, every panel's
  // two-column grid was decorative: the columns opened inside 448px, so each got
  // about 200px and the content truncated to "Bitward...", "communicatio...".
  // Measured from the running app. The page wrapper carries the matching width;
  // neither change works alone.
  return (
    // `styx-app` is the hook of the app's own sheet, components/pay/styx-app.css:
    // the look of 2026-09-30 in the language of Spizz's front end. Classes and
    // structure only below; no condition, handler or prop moved.
    <div className="styx-app mx-auto w-full max-w-md md:max-w-2xl lg:max-w-5xl">
      {/* The stepper guides connect → sign → use. It used to leave once the
          last step was reached, so step 3 had no header and read as a different
          app from steps 1 and 2; since 2026-10-02 it stays, with "Send or
          receive" as the current step. */}
      <div className="styx-app-stepper">
        <Stepper current={step} />
      </div>

      {/* Opened from a /pay link (founder 2026-10-07): what is being paid, above the connect and sign steps. */}
      {isStyxV2() && step < 2 && <PayIntentNote />}

      {/* Gate 1 — connect */}
      {/* Two columns from 1024px, where this app widens: what pressing does on
          the left, the doors on the right, in the order the argument below
          sets. One column below. */}
      {!chainConnected && !inWords && (
        <div className="glass styx-app-gate" data-gate="connect">
          <div className="styx-app-gate-text">
            {/* ⚠️ THIS SCREEN USED TO OPEN ON SOMEBODY ELSE'S WALLET.
                It was titled "Connect a wallet", led with Phantom, and buried
                the P01 key under two folds — so the product's own wallet was
                the third option on a screen about wallets. An external wallet
                is also the WORST option here: it is the account that holds the
                user's real financial life, and a deposit it pays for names
                them. It belongs behind a fold, not in front of one. */}
            {/* Titled for the wallet a tester HAS, not the one they may not.
                The "Connect the P01 extension" button below never renders for
                someone who only has Phantom, so heading their card with the
                extension's name asks them to identify with an object they do
                not own. The key this app derives is still a P01 key, and the
                sentence below says so. */}
            <p className="styx-app-gate-title font-display text-p01-text">{t("pay.connect.title")}</p>
            {/* "post-quantum payments" is the exact phrase the page header of
                app/(pay)/app/page.tsx forbids, and this connect card said it:
                the signature that pays is Ed25519 and stays Ed25519. What is
                post-quantum here is the stealth address and the note
                encryption, hybrid X25519 + ML-KEM-768, so that is what the
                sentence names. Also drops the pre-rename product name. */}
            {/* ⚠️ "the deployment pays the fees" WAS HERE AND IT WAS BACKWARDS.
                A deposit sets `payTx.feePayer = owner` and carries the operator's
                1% in the same signature, so the buyer pays the fees, and the
                only thing the deployment fronts is the refundable proof rent —
                which comes back to the deployment, not to them. The product
                already says this correctly two screens later, on the pool
                panel; a connect card that promises free is a promise the first
                real screen breaks. */}
            {/* ⚠️ THIS PARAGRAPH WAS SIXTY-TWO WORDS OF FEE SCHEDULE AND KEY
                MATERIAL, ON THE SCREEN WHERE NOTHING HAS HAPPENED YET.
                It opened "Everything here runs on a P01 key: subscriptions
                belong to it and notes are sealed to it", then priced a deposit
                to the basis point and named two curve families — all of it
                before the reader has a wallet connected, which means before any
                of it can apply to them. Nobody reads a fee table to decide
                whether to press Connect.

                NOT ONE WORD OF IT IS DELETED. Every sentence is inside the
                <details> below, one click away, under a summary that says what
                is in there. That is the difference between a disclosure and a
                wall: a disclosure is available at the moment it matters, and
                this one is now also available at the moment it matters — the
                deposit screen states its own cost, which is where a price
                belongs.

                The line that stays is the only one that answers the question
                this screen actually asks, which is "what happens if I press
                this". */}
            <p className="styx-app-gate-lede text-sm text-p01-text-muted">
              {t("pay.connect.lede")}
            </p>
            {/* The detail folds under the lede, left-aligned with it: the card
                reads left to right now, words then doors. */}
            <details className="styx-app-more">
              <summary className="cursor-pointer list-none text-xs text-p01-text-muted underline decoration-dotted underline-offset-4 hover:text-p01-cyan">
                {t(isStyxV2() ? "v2.connect.detailSummary" : "pay.connect.detailSummary")}
              </summary>
              <p className="mt-2 text-left text-xs text-p01-text-muted">
                {t(isStyxV2() ? "v2.connect.detail" : "pay.connect.detail")}
              </p>
            </details>
          </div>
          <div className="styx-app-gate-actions">
          {/* ⚠️ ORDER IS THE ARGUMENT HERE.
              A wallet was only ever needed to make a seed recoverable and to
              sign the pre-fund; the funder does the second job now and the
              stored key does the first. And a buyer who connects a wallet is a
              buyer whose deposit can name them — the one thing this product
              exists to avoid. So the device key leads and the wallet folds. */}
          {/* ⚠️ THE PRODUCT'S OWN WALLET, AT THE TOP, WITH ONE CLICK.
              It renders only when the extension actually announced itself
              through the Wallet Standard, so the button never promises
              something that cannot happen. `select()` is enough — the adapter
              connects on selection, which is why there is no second step and
              no modal. */}
          {walletsKnown && p01Extension && (
            <button
              className="btn-primary flex w-full items-center justify-center gap-2"
              onClick={() => select(p01Extension.adapter.name)}
            >
              <Wallet className="h-4 w-4" /> {t("pay.connect.p01Button")}
            </button>
          )}

          {/* ⛔ THE P01 EXTENSION IS THE ONLY WAY IN.
              A key pasted into a text field, a key generated in the page, an
              external wallet — all of it worked, and all of it existed because
              the extension could not announce itself. It can now, so the doors
              that were built around its absence are gone rather than folded:
              a fold is still a decision, and every one of those paths put the
              signing key somewhere weaker than the extension holds it.
              ⚠️ When the extension is missing the screen says so and stops.
              There is deliberately no fallback — a fallback here is how a
              buyer ends up with a key in localStorage they never chose. */}
          {/* ⚠️ THE DOOR THAT WAS BRICKED UP, AND WHY IT IS OPEN AGAIN.
              From 2026-08-17 this screen accepted the P01 extension and nothing
              else. The argument was sound — a buyer who connects an external
              wallet is a buyer whose deposit can name them — but it was applied
              to the wrong object. It did not remove the linkage, it removed the
              only way in: no extension meant the page said so and stopped, so
              shield, subscribe and the whole /pay app were unreachable for
              everyone who did not already have it installed. A guarantee that
              is only true because nothing can run is not a guarantee.
              ⛔ THE ORDER IS STILL THE ARGUMENT. The P01 button is above this
              one and stays there. These are a fallback, rendered under a line
              that says what connecting one costs, and only when the browser
              really has them. Nothing downstream needed changing: `solPub`,
              `doSign` and the signer runtime have always taken the adapter or a
              P01 keypair interchangeably. */}
          {walletsKnown && externalWallets.length > 0 && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center gap-3">
                <div className="h-px flex-1 bg-p01-border" />
                <span className="text-[11px] uppercase tracking-wider text-p01-text-muted">
                  {t("pay.connect.selectWallet")}
                </span>
                <div className="h-px flex-1 bg-p01-border" />
              </div>
              {externalWallets.map((w) => (
                <button
                  key={w.adapter.name}
                  className="btn-secondary flex w-full items-center justify-center gap-2"
                  onClick={() => select(w.adapter.name)}
                >
                  {w.adapter.icon && (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img src={w.adapter.icon} alt="" className="h-4 w-4" aria-hidden="true" />
                  )}
                  {t("pay.connect.otherButton").replace("{name}", w.adapter.name)}
                </button>
              ))}
            </div>
          )}

          {/* Only when there is nothing to press: with wallet buttons listed
              above, a notice about the paused extension was noise (2026-10-02).
              With none, the column would be empty, so it says what to install. */}
          {walletsKnown && !p01Extension && externalWallets.length === 0 && (
            <div className="rounded-lg border border-p01-yellow/30 bg-p01-yellow/5 p-4 text-left" data-testid="no-wallet">
              <p className="text-xs text-p01-text-muted">
                {t(mobileLinks ? "pay.connect.noWalletMobile" : "pay.connect.noWallet")}
              </p>
              {/* A phone: open this page in the wallet's own browser, where the wallet registers itself. */}
              {mobileLinks && (
                <div className="mt-3 grid gap-2">
                  {mobileLinks.map((l) => (
                    <a key={l.name} className="btn-secondary flex w-full items-center justify-center gap-2" href={l.href} rel="noopener noreferrer">
                      {t("pay.connect.openIn").replace("{name}", l.name)}
                    </a>
                  ))}
                </div>
              )}
            </div>
          )}
          {/* Words mode (founder picks 2026-10-15): everywhere, with or without a wallet in this browser */}
          {isStyxV2() && <WordsGate onOpen={setWordsBalance} />}
          </div>
          {/* A buyer that is not a wallet at all.
              Everything downstream already supports this: `p01Keypair` replaces
              the adapter for `solPub`, for `doSign` — nacl, locally, so there is
              no extension, no popup and no request queue to get stuck — and for
              transaction signing. The plumbing existed for the paired-phone
              path; nothing generated a key here.
              It is the honest shape for a subscription buyer. The wallet was
              only ever needed to make a seed recoverable and to sign the
              pre-fund, and the funder does the second job now.
              ⚠️ Held in memory only. Whoever closes this tab loses the identity
              and the license key of anything bought under it, which is why the
              address is shown with an export rather than quietly created. */}
        </div>
      )}

      {/* The device-key backup gate lived here. It guarded a secret this
          page created; the extension holds its own keys and backs them up
          itself, so there is nothing here left to save. */}

      {/* Gate 2 — derive keys */}
      {/* `keyBackedUp` gates this so the backup step is not competing with a
          signature prompt. A device key that is not saved yet has nothing to
          derive TO that the user could keep. */}
      {chainConnected && !identity && !v2Route && (!keyIsDevice || keyBackedUp) && (
        <div className="glass styx-app-gate" data-gate="sign">
          <div className="styx-app-gate-text">
            {/* "Derive your private keys" is the operation's name in the
                source. On the screen it asks a reader to know what deriving is
                before they can decide to do it. */}
            <p className="styx-app-gate-title font-display text-p01-text">{t("pay.derive.title")}</p>
          {/* ⚠️ THE COUNT IS THE ONLY THING A READER NEEDS BEFORE PRESSING,
              and it was the fourth clause of a sixty-word sentence.
              A screen that promises two prompts and shows one reads as a bug,
              and one that promises one and shows two reads as a trap, so the
              count leads and it stays conditional. What the signatures DO, and
              why the second one exists, is a paragraph — it is in the
              <details>, whole, not summarised.
              ⚠️ "never stored" IS SCOPED TO THE WALLET PATH, and has to be. On
              the device path the signing key is in this browser's storage by
              design — that is the whole point of it — so a page that exists to
              correct overstatement must not ship the sentence that would now be
              false. Both branches keep their own ending. */}
          {/* ⚠️ THE PREDICATE IS "IS THE SIGNER OURS", not "have we seen this
              wallet". Since the pass is keyed by the signature (item 17), a
              remembered wallet cannot be recognised before it signs, so it is
              promised two prompts and asked for one. That direction is safe;
              promising one and opening two is the trap the count leads on. */}
          <p className="styx-app-gate-lede text-sm text-p01-text-muted">
            {ownSigner ? t("pay.derive.once") : t("pay.derive.twice")}
          </p>
          <details className="styx-app-more text-left">
            <summary className="cursor-pointer list-none text-xs text-p01-text-muted underline decoration-dotted underline-offset-4 hover:text-p01-cyan">
              {t("pay.derive.detailSummary")}
            </summary>
            <p className="mt-2 text-xs text-p01-text-muted">
              {(ownSigner
                ? t("pay.derive.detailOnce")
                : t("pay.derive.detailTwice")) +
                (keyIsDevice
                  ? t("pay.derive.fromDeviceKey")
                  : t("pay.derive.neverStored"))}
            </p>
          </details>
          </div>
          <div className="styx-app-gate-actions">
          {/* Right above the button it is about (2026-10-02). */}
          <div className="styx-app-admit flex items-start gap-2 rounded-lg border border-p01-yellow/30 bg-p01-yellow/5 p-3 text-xs text-p01-yellow">
            <ShieldQuestion className="mt-0.5 h-4 w-4 shrink-0" />
            {t("pay.derive.onlyOfficial")}
          </div>
          {deriveError && <p className="text-sm text-p01-red">{deriveError}</p>}
          <button
            className="btn-primary flex w-full items-center justify-center gap-2 disabled:opacity-50"
            onClick={deriveSolana}
            disabled={deriving}
          >
            {deriving ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> {t("pay.derive.waiting")}
              </>
            ) : (
              <>
                <KeyRound className="h-4 w-4" /> {t("pay.derive.button")}
              </>
            )}
          </button>
          <button className="styx-app-link text-center text-xs text-p01-text-muted hover:text-p01-cyan" onClick={reset}>
            {t("pay.derive.disconnect")}
          </button>
          </div>
        </div>
      )}

      {/* Ready, v2 switch on (founder 2026-10-04 point 21): the private balance and three tabs, Send, Receive and
          Subscriptions, no Shield tab, the old-note tools under Advanced (components/pay/v2/AppV2.tsx). Solana only,
          like the pools; every other chain keeps the classic send and receive below. privacy-2026-11 fix 11: no v1
          identity first; the balance's card asks its own signature, the older pools ask theirs when used. */}
      {v2Owner && solPub && (
        <PayV2Live
          key={v2Owner}
          v1Identity={v1Identity}
          owner={solPub}
          connection={connection}
          signOne={signSolanaTx}
          signAll={signSolanaTxs}
          localKey={v2LocalKey}
          confirmWallet={confirmV2Wallet}
          openWithSignature={openV2Balance}
          signing={v2Signing}
        >
        <AppV2
          meta={identity?.meta ?? null}
          v1Identity={v1Identity}
          owner={solPub}
          connection={connection}
          signOne={signSolanaTx}
          token={poolToken}
          onSendBusy={onSendBusy}
          onToolsBusy={onPoolBusy}
          walletButton={
            <button onClick={reset} className="styx-app-wallet" title={solLabel}>
              <Power className="h-3.5 w-3.5" aria-hidden="true" /> {solLabel}
            </button>
          }
        />
        </PayV2Live>
      )}

      {inWords && wordsBalance && (
        <WordsApp key={wordsBalance.storeName} session={wordsBalance} connection={connection} token={poolToken} onClose={() => setWordsBalance(null)} onSwitch={setWordsBalance} onSendBusy={onSendBusy} onToolsBusy={onPoolBusy} />
      )}

      {/* Ready — tabs */}
      {chainConnected && identity && !v2Route && (
        <div className="styx-app-ready">
          <div className="styx-app-toolbar">
            {/* A row of cells, the open tab filled, as the site's tab bars are
                (Spizz's SDK tabs). On a narrow screen the cells wrap into a
                grid instead of scrolling sideways. */}
            <div className="styx-app-tabs">
              {/* Pool, subscribe and subs are Solana-only: all three drive the
                  denominated pool, which exists on Solana alone.

                  The loop variable is `tabId`, not `t`: `t` is the translator
                  in this component now, and a map that shadowed it would call
                  the tab id as a function. Renamed rather than aliasing the
                  translator, so nothing here can quietly reach the wrong one.
                  Shield ("pool") leads since 2026-10-03: it is the tab the app
                  opens on, and the first thing a new note needs. */}
              {((chain === "solana"
                ? ["pool", "send", "receive", "subscribe", "subs"]
                : ["send", "receive"]) as Tab[]).map((tabId) => (
                <button
                  key={tabId}
                  onClick={() => setTab(tabId)}
                  title={busyTabs[tabId] ? t("pay.tabs.busyTitle") : undefined}
                  className="styx-app-tab"
                  data-active={tab === tabId ? "true" : undefined}
                  aria-current={tab === tabId ? "true" : undefined}
                >
                  {t(TAB_LABEL_KEY[tabId])}
                  {/* The way back to a running operation: an amber cell that
                      blinks in two steps. It is the app's own progress, so the
                      hold that stills the page's grounds does not still it. */}
                  {busyTabs[tabId] && (
                    <span className="styx-app-busy" role="img" aria-label={t("pay.tabs.busyLabel")} />
                  )}
                </button>
              ))}
            </div>
            {/* The asset, once there is something to do with it: the pool and
                subscribe tabs read it. Until 2026-10-02 it floated above every
                gate, before a wallet was even connected. With the v2 switch on
                there is no asset at all: v2 is SOL only and AppV2 replaces this
                step (2026-10-08; main showed a static SOL label above the steps). */}
            {!isStyxV2() && (
              <div className="styx-app-asset">
                <label className="styx-app-asset-label block text-xs uppercase tracking-wider text-p01-text-muted">
                  {t("pay.asset")}
                </label>
                <ChainCoinSelector assets={selectorAssets} selected={asset} onSelect={setAsset} />
              </div>
            )}
            <button
              onClick={reset}
              className="styx-app-wallet"
              title={solLabel}
            >
              <Power className="h-3.5 w-3.5" aria-hidden="true" /> {solLabel}
            </button>
          </div>

          {asset.status === "coming-soon" && (
            <div className="card p-6 text-center text-sm text-p01-text-muted">
              {t("pay.comingSoon").replace("{name}", asset.name)}
            </div>
          )}

          {/* Keep-alive panels: each mounts on first visit and is then only
              HIDDEN on tab switch, never unmounted. The panels report their
              in-flight state through onBusyChange from an effect whose cleanup
              clears the flag on unmount, which is correct precisely because,
              with this structure, unmount only happens on disconnect. A shield
              left mid-flight keeps its progress bar, keeps its badge, and is
              exactly where the user left it when they come back. It also means
              a tab's scan runs once per session, not once per visit. */}
          {(() => {
            const comingSoon = asset.status === "coming-soon";
            const show = (t: Tab) => (tab === t && !comingSoon ? undefined : "hidden");
            return (
              <>
                {visited.has("send") && (
                  // The note handoff needs the pool session key and the wallet
                  // that owns the local note blobs. Solana-only, like the pools.
                  <div className={clsx("styx-app-pane", show("send"))}>
                    <SendForm
                      adapter={adapter}
                      asset={asset}
                      meta={chain === "solana" ? identity.meta : null}
                      owner={chain === "solana" ? solPub : null}
                      onBusyChange={onSendBusy}
                    />
                  </div>
                )}
                {visited.has("receive") && (
                  // Receiving means importing a sealed note, which needs the
                  // pool session key and the wallet that owns the local note
                  // store. Same nullable contract as SendForm; the panel
                  // explains a missing session itself.
                  <div className={clsx("styx-app-pane", show("receive"))}>
                    <ReceivePanel
                      adapter={adapter}
                      identity={identity}
                      destination={destination}
                      meta={chain === "solana" ? identity.meta : null}
                      owner={chain === "solana" ? solPub : null}
                      onBusyChange={onReceiveBusy}
                    />
                  </div>
                )}
                {visited.has("pool") && chain === "solana" && solPub && (
                  <div className={clsx("styx-app-pane", show("pool"))}>
                    <PoolPanel
                      meta={identity.meta}
                      owner={solPub}
                      connection={connection}
                      signOne={signSolanaTx}
                      token={poolToken}
                      onBusyChange={onPoolBusy}
                    />
                  </div>
                )}
                {visited.has("subscribe") && chain === "solana" && solPub && (
                  // Same shape as the pool tab: subscribing pre-funds an
                  // ephemeral with ONE wallet-signed transfer, then the
                  // ephemeral does the rest. `signSolanaTx` is passed through
                  // nullable on purpose: the panel reports a watch-only wallet
                  // itself, with a reason, instead of being hidden behind a
                  // generic card here.
                  <div className={clsx("styx-app-pane", show("subscribe"))}>
                    <SubscribePanel
                      meta={identity.meta}
                      owner={solPub}
                      connection={connection}
                      signOne={signSolanaTx}
                      token={poolToken}
                      onBusyChange={onSubscribeBusy}
                    />
                  </div>
                )}
                {visited.has("subs") && chain === "solana" && solPub && (
                  // Read-only: the subscriptions this browser opened, their
                  // standing and their license key, re-derived in the Worker on
                  // demand. No signer on purpose; this tab never sends a
                  // transaction. `meta` identifies the Worker session that
                  // holds the note secrets.
                  <div className={clsx("styx-app-pane", show("subs"))}>
                    <SubscriptionsPanel
                      meta={identity.meta}
                      owner={solPub}
                      connection={connection}
                    />
                  </div>
                )}
              </>
            );
          })()}
        </div>
      )}

      {showP01 && (
        <P01ConnectModal
          onClose={() => setShowP01(false)}
          onConnected={(kp) => {
            setP01Keypair(kp);
            setShowP01(false);
          }}
        />
      )}
    </div>
  );
}
