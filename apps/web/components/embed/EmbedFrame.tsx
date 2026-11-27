"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type MutableRefObject, type ReactNode } from "react";
// the app's own pieces the frame reuses (the unclaimed-links row and its count badge)
import "@/components/pay/styx-app.css";
import dynamic from "next/dynamic";
import { useConnection } from "@solana/wallet-adapter-react";
import { Check, Loader2, Share2, X } from "lucide-react";
import { useT } from "@/i18n";
import { WalletProvider } from "@/components/WalletProvider";
import { INPUT, PRIMARY, WARN } from "@/components/pay/v2/parts";
import UnclaimedLinks from "@/components/pay/v2/UnclaimedLinks";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { checkFreeAmount, EXIT_GRID_LAMPORTS, formatSol, parseRecipient, requestAmount, toLamports } from "@/lib/pay-v2/amount";
import { claimShareMessage, claimShareUrl, readClaimLink } from "@/lib/pay-v2/claimLink";
import { errorKey, redactError } from "@/lib/pay-v2/errors";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import type { LockDraftView, Payee, PaymentPlan, PreparedPayment } from "@/lib/pay-v2/core";
import { idbStore } from "@/lib/v2/live/idbStore";
import { openShortLinkHere } from "@/lib/net/shortLinkRead";
import { readShortLink } from "@protocol-01/pool-core/short-link";
import { linkMinimum } from "@protocol-01/pool-core/link-floor";
// the subpath, not the package index (the X lock's codec, xlock2-2026-10-18)
import { isLockedPayload, normalizeHandle, readLockedLink, type LockedView } from "@protocol-01/pool-core/x-lock";
import LockedLinkClaim from "@/components/xlock/LockedLinkClaim";
import { useConfirmGate } from "@/lib/embed/confirmGate";
import { claimPageBase, type Integrator } from "@/lib/embed/integrators";
import { intentUrl } from "@/lib/embed/intent";
import { moneyHeld } from "@/lib/pay-v2/hold";
import { FRAME_KEY, openWalletTab, type FrameKeySession } from "./frameKey";
import type { SelfLinkKind } from "@/lib/embed/pairing";
import { embedThemeProps } from "./embedTheme";
import { Ferry } from "./Ferry";
import { acceptAmountUpdate, acceptRequest, frameIntegrator, parentAllowed, readyMessage, sizeMessage, statusMessage, type EmbedRequest, type EmbedStatus } from "@/lib/embed/protocol";

const PayV2Live = dynamic(() => import("@/lib/v2/live/PayV2Live"), { ssr: false });

/** the frame's own random key that seals its balance in the site's partitioned storage (never a protocol secret) */
const LOCAL_KEY = "frame:local-key";
const TERMINAL: readonly EmbedStatus[] = ["sent", "claimed", "cancelled", "refused", "failed"];
// a claim whose payment is still landing tries again by itself, at /app's pace (ClaimBlock's CLAIM_RETRY_MS and
// CLAIM_RETRY_FOR_MS, not imported: that module would bring /app's set-up dialogs into the frame)
const CLAIM_RETRY_MS = 20_000;
const CLAIM_RETRY_FOR_MS = 15 * 60_000;
const isUnlanded = (e: unknown) => typeof e === "object" && e !== null && (e as { code?: unknown }).code === "claim-unlanded";

export const frameStoreName = (integratorId: string) => `styx-embed-pb-${integratorId}`;

/**
 * sdkux-2026-10-17 (founder): the loader's inline mode mounts this frame in the partner's own card, under its "Pay
 * privately" option, instead of an overlay: /embed/<id>?layout=inline. A compact layout, and the frame's height told
 * to the loader (sizeMessage), nothing else. Everything that changes with the user's state (pairing, funding, the
 * balance, the confirm, an error, the link) sits in ONE box of a fixed height, so the height the partner page reads
 * never tells it whether the user has a balance here, lacks funds or met an error: only the width of its own card
 * moves it.
 */
export function inlineLayout(search: string): boolean {
  return new URLSearchParams(search).get("layout") === "inline";
}
/**
 * framedesign-2026-10-20 (founder): the inline frame is ONE compact block, every state the same height: the loader's
 * own first height (styx.js INLINE_FRAME, 160 px), so nothing moves when it draws and nothing moves after.
 */
export const INLINE_BOX_REM = 10;
/** one row more at an integrator whose config offers the X lock: its own config, so the height still tells nothing */
export const INLINE_LOCK_REM = 2.25;
export const inlineBoxRem = (i: Integrator | null) => INLINE_BOX_REM + (i?.xLock ? INLINE_LOCK_REM : 0);
const Inline = createContext(false);
/**
 * The inline block's foot, from FrameBody: "Done" once the payment or the claim ended, the unclaimed links (opened on
 * demand, in place of the block) and, for a claim, the same claim on styx.cash.
 */
type Slots = { done: (() => void) | null; links: ReactNode; claimOnStyx: ReactNode; withdraw: ReactNode };
const InlineSlots = createContext<Slots>({ done: null, links: null, claimOnStyx: null, withdraw: null });
/** the integrator's name, for the mark's tooltip (what it learns) */
const InlineName = createContext<string | null>(null);
/** a card in the overlay; plain rows in the inline frame, which already sits in the partner's card */
const useCard = (gap = "space-y-3") => (useContext(Inline) ? "space-y-2" : `card ${gap} p-4`);

/** The frame's local key: drawn once and kept beside the sealed balance, in this site's partition of styx.cash's storage. */
export async function frameLocalKey(storeName: string): Promise<Uint8Array> {
  const store = idbStore(storeName);
  const had = await store.get(LOCAL_KEY);
  if (had && had.length === 32) return had;
  const k = crypto.getRandomValues(new Uint8Array(32));
  await store.put(LOCAL_KEY, k);
  return k;
}

function ancestorOrigins(): string[] | null {
  const a = (window.location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins;
  return a ? Array.from(a) : null;
}

type Tell = (status: EmbedStatus) => void;

/**
 * The partner's amount updates (team lead 2026-10-17): before the send only. `locked` from the first click that sends
 * (or a cancel, or a refused request) on: every later update is ignored and logged. `onUpdate` is the payment card's,
 * called at once when an update arrives, before React draws it: it disarms the confirm and marks the proof stale, so
 * a click that lands right after (the bait and switch) is refused at either amount.
 */
type AmountGuard = { locked: boolean; onUpdate: ((amount: string) => void) | null };

/**
 * The SDK v2's frame (app/embed/[integrator], sdkv2-2026-10-17). It serves the integrator its path names, only inside
 * one of that integrator's pages, takes one request from it (a link payment or a claim, lib/embed/protocol.ts), and
 * tells it statuses only. Everything else stays here: this site's private balance (PayV2Live in its frame mode, its
 * words from the key model of frameKey.tsx, never shown), the proof, the payment, the link and its sharing.
 */
export default function EmbedFrame({ integratorId }: { integratorId: string }) {
  const t = useT();
  const [integrator] = useState(() => frameIntegrator({ id: integratorId, framed: window.parent !== window }));
  const [request, setRequest] = useState<EmbedRequest | null>(null);
  // the amount asked now: the request's, then the partner's updates before the send
  const [amount, setAmount] = useState<string | null>(null);
  const guard = useRef<AmountGuard>({ locked: false, onUpdate: null });
  // refused from the first draw (not v2, no integrator for this path, a parent off its origins): nothing is posted,
  // not a ready, not a height
  const [refused] = useState(() => !isStyxV2() || !integrator || !parentAllowed(integrator, ancestorOrigins()));
  const partner = useRef<string | null>(null);
  const told = useRef<EmbedStatus | null>(null);
  const [inline] = useState(() => inlineLayout(window.location.search));
  const root = useRef<HTMLDivElement>(null);

  /** a status to the partner's origin alone; one final status, then only "closed" */
  const tell = useCallback<Tell>(
    (status) => {
      if (!request || !partner.current) return;
      if (told.current && TERMINAL.includes(told.current) && status !== "closed") return;
      told.current = status;
      window.parent.postMessage(statusMessage(request.id, status), partner.current);
    },
    [request],
  );

  useEffect(() => {
    if (refused || !integrator) return;
    let taken: EmbedRequest | null = null;
    const onMessage = (e: MessageEvent) => {
      const m = { origin: e.origin, source: e.source, data: e.data };
      if (taken) {
        // one request per frame; then only a new amount for it, from the same parent and origin, in its exact shape
        const a = acceptAmountUpdate(m, { parent: window.parent, partner: partner.current, request: taken });
        if (a === null) return;
        if (guard.current.locked) return void console.info("Styx: an amount change after the payment started is ignored.");
        guard.current.onUpdate?.(a);
        setAmount(a);
        return;
      }
      const r = acceptRequest(m, { parent: window.parent, integrator });
      if (!r) return;
      taken = r;
      partner.current = e.origin;
      setRequest(r);
      if (r.mode !== "claim") setAmount(r.amount);
    };
    window.addEventListener("message", onMessage);
    // to each of its origins in turn: only a parent of one of them hears it
    for (const o of integrator.origins) window.parent.postMessage(readyMessage(), o);
    return () => window.removeEventListener("message", onMessage);
  }, [integrator, refused]);

  // the inline frame's height, the one thing besides ready and statuses it posts: before the request to each of the
  // integrator's origins (as ready), then to the partner's alone; a refused frame posts nothing
  useEffect(() => {
    const el = root.current;
    if (!inline || refused || !integrator || !el || typeof ResizeObserver === "undefined") return;
    let last = -1;
    const post = () => {
      const m = sizeMessage(el.getBoundingClientRect().height);
      if (m.height === last) return;
      last = m.height;
      if (partner.current) window.parent.postMessage(m, partner.current);
      else for (const o of integrator.origins) window.parent.postMessage(m, o);
    };
    const observer = new ResizeObserver(post);
    observer.observe(el);
    post();
    return () => observer.disconnect();
  }, [inline, refused, integrator]);

  const shown = !!integrator && !refused;
  const content =
    refused || !integrator ? (
      <div className={inline ? "space-y-2" : "card space-y-2 p-4"} data-testid="embed-refused">
        <p className="text-sm text-p01-text">{t("v2.embed.refusedTitle")}</p>
        <p className="text-xs text-p01-text-muted">{t("v2.embed.refusedBody")}</p>
      </div>
    ) : !request ? (
      <p className="flex items-center gap-1.5 text-xs text-p01-text-muted" role="status">
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {t("v2.embed.waiting")}
      </p>
    ) : (
      <WalletProvider network="devnet">
        <FrameLive integrator={integrator} request={request} amount={amount ?? ""} guard={guard} tell={tell} />
      </WalletProvider>
    );
  // framedesign-2026-10-20 (founder): no title bar, no rule, no footer; the block is the partner's, with the Styx mark
  if (inline)
    return (
      <Inline.Provider value>
        <div ref={root} data-testid="embed-frame" data-layout="inline" {...embedThemeProps(shown ? integrator : null, "w-full")}>
          <div className="flex flex-col overflow-y-auto px-4 py-3" style={{ height: `${inlineBoxRem(shown ? integrator : null)}rem` }} data-testid="embed-box">
            {!shown ? (
              <Block
                data-testid="embed-refused"
                top={
                  <Top>
                    <p className="embed-title">{t("v2.embed.refusedTitle")}</p>
                  </Top>
                }
                line={<p className="embed-line embed-quiet">{t("v2.embed.refusedBody")}</p>}
              />
            ) : (
              <InlineName.Provider value={integrator.name}>{request ? content : <InlineBusy amount="" text={t("v2.embed.waiting")} />}</InlineName.Provider>
            )}
          </div>
        </div>
      </Inline.Provider>
    );

  return (
    // the integrator's look comes from its config (colours, a face, corners, a logo styx.cash serves), never from the
    // partner's page
    <div data-testid="embed-frame" {...embedThemeProps(integrator && !refused ? integrator : null, "mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 p-5")}>
      <header style={integrator && !refused ? { borderBottom: `2px solid ${integrator.theme.accent}`, paddingBottom: 8 } : undefined}>
        <p className="font-display text-base text-p01-text">Styx</p>
        {integrator && !refused && (
          <p className="mt-1 flex items-center gap-2 text-xs text-p01-text-muted" data-testid="embed-partner">
            {/* a wordmark keeps its own width: 16 px high */}
            {integrator.logo && <img src={integrator.logo} alt="" height={16} style={{ height: 16, width: "auto" }} data-testid="embed-logo" />}
            {t("v2.embed.askedBy").replace("{name}", integrator.name)}
          </p>
        )}
      </header>
      {content}
      {integrator && request && <p className="text-xs text-p01-text-dim">{t("v2.embed.partnerSees").replace("{name}", integrator.name)}</p>}
      <p className="text-xs text-p01-text-dim">{t("v2.embed.devnet")}</p>
    </div>
  );
}

type Asked = { amount: string; guard: MutableRefObject<AmountGuard> };

function FrameLive({ integrator, request, amount, guard, tell }: { integrator: Integrator; request: EmbedRequest; tell: Tell } & Asked) {
  const { connection } = useConnection();
  const storeName = frameStoreName(integrator.id);
  const [localKey, setLocalKey] = useState<Uint8Array | null>(null);
  const [words, setWords] = useState<string[] | null>(null);
  // the key model's first-party step, while it can still be asked (to fund this balance, or to end)
  const [session, setSession] = useState<FrameKeySession | null>(null);
  useEffect(() => {
    let live = true;
    void frameLocalKey(storeName).then((k) => live && setLocalKey(k), () => tell("failed"));
    return () => {
      live = false;
    };
  }, [storeName, tell]);
  const frame = useMemo(() => ({ storeName, words }), [storeName, words]);
  const inline = useContext(Inline);
  if (!localKey) return inline ? <InlineBusy amount={request.mode === "claim" ? "" : showSol(amount)} text="" /> : <Busy text="" />;
  return (
    <PayV2Live owner={null} connection={connection} signOne={null} localKey={localKey} frame={frame}>
      <FrameBody integrator={integrator} request={request} amount={amount} guard={guard} tell={tell} onWords={setWords} session={session} onSession={setSession} />
    </PayV2Live>
  );
}

function FrameBody(
  props: {
    integrator: Integrator;
    request: EmbedRequest;
    tell: Tell;
    onWords: (w: string[]) => void;
    session: FrameKeySession | null;
    onSession: (s: FrameKeySession) => void;
  } & Asked,
) {
  const { integrator, request, amount, guard, tell, onWords, session, onSession } = props;
  const t = useT();
  const inline = useContext(Inline);
  const { wallet, privateBalance, opening } = usePayV2();
  const name = integrator.name;
  const slot = useSlot();
  // PayV2Live's frame mode waits (signToOpen set, nothing open) until the key model hands this site its balance
  const needsPair = !wallet && !opening && !!privateBalance?.signToOpen;
  // drawn again at every event of the core, so the end of the first sync shows here whatever else changes
  const [, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const synced = !!wallet && (wallet.syncState?.().everSynced ?? true);
  // founder 2026-10-17: the partner's own claim page first; styx.cash is the bonus, a new tab with the secret after
  // its "#" only (never a query), opened by the user's click inside this frame: the partner page never sees it. Gone
  // once the link is claimed, does not open or has expired: styx.cash could not claim it either. A payment ends when
  // it is sent, cancelled or refused: the inline frame then offers "Done"
  const [ended, setEnded] = useState(false);
  const onEnded = useCallback(() => setEnded(true), []);
  // a claim needs no funds: once the balance is open, the first-party step ends (its tab closes itself)
  useEffect(() => {
    if (request.mode === "claim" && wallet && session?.alive()) session.fund(null);
  }, [request.mode, wallet, session]);

  // inline, the amount the partner asked, while nothing else is known yet (a claim names none)
  const asked = request.mode === "claim" ? "" : showSol(amount);
  const setup = (
    <FRAME_KEY.Setup
      integrator={integrator}
      compact={inline}
      onWords={(w, s) => {
        onWords(w);
        onSession(s);
      }}
    />
  );
  let body: ReactNode;
  if (needsPair)
    body = inline ? (
      <Block top={<Top>{asked ? <Figure amount={asked} /> : <p className="embed-title">{t("v2.embed.claimFor")}</p>}</Top>} action={setup} />
    ) : (
      setup
    );
  else if (!wallet) body = inline ? <InlineBusy amount={asked} text={t("v2.embed.openingShort")} /> : <Busy text={t("v2.embed.opening").replace("{name}", name)} />;
  else if (!synced) body = inline ? <InlineBusy amount={asked} text={t("v2.embed.syncingShort")} /> : <Busy text={t("v2.embed.syncing").replace("{name}", name)} />;
  else if (request.mode === "link") body = <LinkPay integrator={integrator} amount={amount} guard={guard} tell={tell} session={session} onSession={onSession} onEnded={onEnded} />;
  else if (request.mode === "send")
    body = <SendTo integrator={integrator} amount={amount} guard={guard} to={request.to} tell={tell} session={session} onSession={onSession} onEnded={onEnded} />;
  else body = <LinkClaim integrator={integrator} secret={request.secret} tell={tell} onEnded={onEnded} />;

  const claimOnStyx = request.mode === "claim" && !ended && (
    <a
      href={`${window.location.origin}/r#${request.secret}`}
      target="_blank"
      rel="noopener noreferrer"
      className={inline ? "embed-textlink" : "block text-center text-xs text-p01-text-muted underline underline-offset-2"}
      data-testid="embed-claim-styx"
    >
      {t(inline ? "v2.embed.claimOnStyxShort" : "v2.embed.claimOnStyx")}
    </a>
  );
  // this site's unclaimed links: copied again or, past their 7 days, taken back here (inline: on demand, in place of
  // the block, so the block keeps its height and says nothing more until asked)
  const [view, setView] = useState<"block" | "links" | "withdraw">("block");
  const linksOpen = view === "links";
  const linksOn = !!wallet && synced && request.mode === "link";
  const unclaimed = linksOn ? (safe(() => wallet.claimRefunds?.().filter((c) => !c.claimed).length ?? 0) ?? 0) : 0;
  // framedesign-2026-10-20 (founder): this site's balance withdraws to the user's own wallet, from the block's foot
  const p = wallet && synced ? safe(() => wallet.poolParams()) : null;
  const readyNow = wallet && synced ? (safe(() => wallet.balance().v2.ready) ?? 0n) : 0n;
  const withdrawOn = !!wallet?.withdraw && request.mode !== "claim" && !!p && readyNow >= (p.V_exit ?? 0n) + p.F;
  if (inline) {
    const links = unclaimed > 0 && (
      <button type="button" className="embed-textlink" title={t("v2.embed.linksTitle")} onClick={() => setView("links")} data-testid="embed-links-open">
        {t("v2.embed.links").replace("{n}", String(unclaimed))}
      </button>
    );
    const withdraw = withdrawOn && (
      <button type="button" className="embed-textlink" title={t("v2.embed.withdrawTitle")} onClick={() => setView("withdraw")} data-testid="embed-withdraw-open">
        {t("v2.embed.withdrawOpen")}
      </button>
    );
    return (
      // "Done" once it ended, in the block's own foot or as its one action (devnet r3: never under the fixed box)
      <InlineSlots.Provider value={{ done: ended ? () => tell("closed") : null, links, claimOnStyx, withdraw }}>
        <div className="h-full" hidden={view !== "block"}>
          {body}
        </div>
        {view === "withdraw" && <Withdraw integrator={integrator} onBack={() => setView("block")} />}
        {linksOn && linksOpen && (
          <div className="embed-links relative h-full overflow-y-auto" data-testid="embed-links">
            <button type="button" className="embed-textlink absolute right-0 top-0 text-[11px]" onClick={() => setView("block")} data-testid="embed-links-close">
              {t("v2.embed.linksBack")}
            </button>
            <UnclaimedLinks slot={slot} />
          </div>
        )}
      </InlineSlots.Provider>
    );
  }
  return (
    <div className="space-y-4">
      {body}
      {claimOnStyx}
      {linksOn && <UnclaimedLinks slot={slot} />}
      <button type="button" className="btn-secondary w-full" onClick={() => tell("closed")} data-testid="embed-close">
        {t("v2.embed.done")}
      </button>
    </div>
  );
}

/** the chain's slot, read once a minute (the take-back of an expired link) */
function useSlot(): bigint | null {
  const { connection } = useConnection();
  const [slot, setSlot] = useState<bigint | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => void connection.getSlot().then((x) => live && setSlot(BigInt(x)), () => undefined);
    read();
    const timer = setInterval(read, 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [connection]);
  return slot;
}

function Busy({ text }: { text: string }) {
  return (
    <p className="flex items-center gap-1.5 text-xs text-p01-text-muted" role="status">
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {text}
    </p>
  );
}

/**
 * framedesign-2026-10-20 (founder): the inline block's pieces. Every state draws the same four rows in the same
 * place: the figure and the Styx mark, the one action, its one line, then a small foot. The partner's face, colours
 * and corners (embedTheme.css); Styx shows only as the mark, in its own colours, and the devnet tag.
 */
function Mark() {
  const t = useT();
  const name = useContext(InlineName);
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <span className="embed-tag" title={t("v2.embed.devnet")} data-testid="embed-devnet">
        {t("v2.embed.devnetTag")}
      </span>
      <span className="embed-mark" title={name ? t("v2.embed.partnerSees").replace("{name}", name) : undefined} data-testid="embed-mark">
        <svg viewBox="0 0 24 24" width="10" height="10" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d="M8 11V8a4 4 0 0 1 8 0v3" />
        </svg>
        {t("v2.embed.mark")}
      </span>
    </span>
  );
}

function Top({ children }: { children?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">{children}</div>
      <Mark />
    </div>
  );
}

/** the amount, large; a small quiet figure beside it (the fee, or what became of it) */
function Figure({ amount, sub }: { amount: string; sub?: ReactNode }) {
  if (!amount) return null;
  return (
    <p className="flex min-w-0 items-baseline gap-2" data-testid="embed-amount-line">
      <span className="embed-amount">
        {amount} <span className="embed-unit">SOL</span>
      </span>
      {sub && (
        <>
          {" "}
          <span className="embed-sub">{sub}</span>
        </>
      )}
    </p>
  );
}

function Block({ top, action, line, foot, ...rest }: { top: ReactNode; action?: ReactNode; line?: ReactNode; foot?: ReactNode } & ComponentProps<"div">) {
  return (
    <div {...rest} className="flex h-full flex-col">
      {top}
      <div className="mt-auto space-y-1.5">
        {action}
        {line}
      </div>
      <div className="embed-foot mt-1.5">{foot}</div>
    </div>
  );
}

/** what became of the payment, beside its amount */
function Said({ text, ok }: { text: string; ok?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1">
      {ok && <Check className="h-3 w-3" aria-hidden="true" />}
      {text}
    </span>
  );
}

/** where the button will be, with what happens now; the ferryman for a claim into this site balance (founder) */
function Skeleton({ text, testid, ferry }: { text: string; testid?: string; ferry?: boolean }) {
  return (
    <p className="embed-skeleton" role="status" data-testid={testid}>
      {ferry ? <Ferry size="1.75rem" /> : <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />} {text}
    </p>
  );
}

/** a wait in the block's line: the ferryman, as tall as the line, beside its words (embedTheme.css .embed-wait) */
function Waiting({ text }: { text: ReactNode }) {
  return (
    <>
      <Ferry size="1.875rem" />
      <span>{text}</span>
    </>
  );
}

function InlineBusy({ amount, text }: { amount: string; text: string }) {
  return <Block top={<Top>{amount ? <Figure amount={amount} /> : null}</Top>} action={<Skeleton text={text} />} line={<p className="embed-line" />} />;
}

/** "Done", once the payment or the claim ended: `primary` when it is the block's one action */
function DoneButton({ primary }: { primary?: boolean }) {
  const t = useT();
  const { done } = useContext(InlineSlots);
  if (!done) return primary ? <p className="embed-skeleton" aria-hidden="true" /> : null;
  return (
    <button type="button" className={primary ? PRIMARY : "embed-textlink"} onClick={done} data-testid="embed-close">
      {t("v2.embed.done")}
    </button>
  );
}

/** an amount as the frame shows it: the partner's text in SOL, written the way formatSol writes it */
const showSol = (amount: string) => {
  const l = toLamports(amount);
  return typeof l === "bigint" ? formatSol(l) : amount;
};

/**
 * framedesign-2026-10-20 (the owner's "the payment could not be built", nothing else to read): a failure the frame says
 * in its line also goes to the console, redacted (lib/pay-v2/errors.ts redactError), with the step, as /app's scheduled
 * send does (founder 2026-10-07): the core's own words name the check ("witness outside the relation: Membership(0)").
 */
function said(e: unknown, step: "plan" | "proof" | "send" | "claim"): unknown {
  console.warn(`[styx] the frame's ${step} stopped: ${redactError(e)}`);
  return e;
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}

/** payLink: a claim link of the partner's amount from this site's balance; the link is shown and shared here only. */
type PayProps = {
  integrator: Integrator;
  amount: string;
  tell: Tell;
  session: FrameKeySession | null;
  onSession: (s: FrameKeySession) => void;
  /** the payment ended here: sent, cancelled or refused */
  onEnded?: () => void;
  /** the partner's amount updates, before the send only */
  guard?: MutableRefObject<AmountGuard>;
};

/**
 * send (founder pick 2026-10-17): the partner names a Styx address or a Styx payment request and the amount; the frame
 * shows both and the user confirms behind the same gate as a link. A public Solana wallet is refused: paying one shows
 * the amount and the receiver on chain. A request that names another amount is refused too.
 */
function SendTo(props: PayProps & { to: string }) {
  const t = useT();
  const inline = useContext(Inline);
  const payee = parseRecipient(props.to);
  const ok = !!payee && (payee.kind === "request" || payee.kind === "static");
  const asked = payee?.kind === "request" ? requestAmount(payee.text) : 0n;
  const lamports = toLamports(props.amount);
  const mismatch = asked > 0n && typeof lamports === "bigint" && asked !== lamports;
  const { tell, onEnded, guard } = props;
  useEffect(() => {
    if (ok && !mismatch) return;
    if (guard) guard.current.locked = true;
    tell("refused");
    onEnded?.();
  }, [ok, mismatch, tell, onEnded, guard]);
  if (!ok || mismatch)
    return inline ? (
      <Block
        top={
          <Top>
            <Figure amount={showSol(props.amount)} />
          </Top>
        }
        action={<DoneButton primary />}
        line={
          <p className="embed-line text-p01-yellow" title={t(mismatch ? "v2.embed.sendMismatch" : "v2.embed.sendRefused")} data-testid="embed-send-refused">
            {t(mismatch ? "v2.embed.sendMismatch" : "v2.embed.sendRefusedShort")}
          </p>
        }
      />
    ) : (
      <p className={WARN} data-testid="embed-send-refused">
        {t(mismatch ? "v2.embed.sendMismatch" : "v2.embed.sendRefused")}
      </p>
    );
  return <LinkPay {...props} payee={payee} />;
}

function LinkPay(props: PayProps & { payee?: Payee }) {
  const { integrator, amount, tell, session, onSession, onEnded, guard } = props;
  const inline = useContext(Inline);
  const slots = useContext(InlineSlots);
  const cardClass = useCard();
  // a link payment (payLink) unless the partner named a Styx recipient (send)
  const payee: Payee = props.payee ?? { kind: "claim" };
  const toStyx = payee.kind === "request" || payee.kind === "static";
  const t = useT();
  const { wallet } = usePayV2();
  const card = useRef<HTMLDivElement>(null);
  const gate = useConfirmGate(undefined, card);
  const [tick, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const params = useMemo(() => safe(() => wallet?.poolParams() ?? null), [wallet]);
  const balance = useMemo(() => safe(() => wallet?.balance() ?? null), [wallet, tick]);
  const fee = params?.F ?? 0n;
  const ready = balance?.v2.ready ?? 0n;
  const maturing = balance ? balance.v2.maturing.reduce((s, n) => s + n.v, 0n) : 0n;
  const lamports = toLamports(amount);
  // privacy-2026-11 fix 10: a link payment carries at least the link minimum, so its claim keeps something after F
  const minPay = params ? (toStyx ? params.V_min : linkMinimum(params)) : 0n;
  const check = checkFreeAmount(amount, { spendable: ready, fee, min: minPay });
  const short = typeof lamports === "bigint" && !check.ok && check.reason === "overBalance" ? lamports + fee - ready : 0n;
  const [prepared, setPrepared] = useState<PreparedPayment | null>(null);
  // The hold on money just added (D39 to D49): a balance of this frame that holds a deposit of its own in its hold
  // (rare: it is funded by payments) proves nothing and pays nothing here; the frame says so and offers the same
  // payment on styx.cash, where the hold's screen is. The partner's page hears nothing of it: no status, no size.
  const [heldHere, setHeldHere] = useState(false);
  // a click the gate refused (a press from before the frame was in view and in focus for a second): never swallowed,
  // the user is told to click again; the anti-clickjacking rule itself is unchanged
  const [refused, setRefused] = useState(false);
  // the amount the user is asked to confirm now, set at once by an update (before React draws it), and the amount the
  // prepared proof pays: a click pays only when both are the same (the bait and switch: an update just before a click)
  const wanted = useRef<bigint | null>(typeof lamports === "bigint" ? lamports : null);
  const preparedFor = useRef<bigint | null>(null);
  useEffect(() => {
    wanted.current = typeof lamports === "bigint" ? lamports : null;
  }, [lamports]);
  const { disarm } = gate;
  useEffect(() => {
    if (!guard) return;
    const g = guard.current;
    g.onUpdate = (a) => {
      const v = toLamports(a);
      wanted.current = typeof v === "bigint" ? v : null;
      disarm();
      setRefused(false);
    };
    return () => {
      g.onUpdate = null;
    };
  }, [guard, disarm]);
  const [state, setState] = useState<
    { phase: "idle" | "sending" } | { phase: "failed"; reason: string } | { phase: "sent"; link: string | null; locked?: { text: string | null; handle: string } }
  >({ phase: "idle" });
  // xlock2-2026-10-18 (founder 2026-10-17): at an integrator whose own X app is registered, the sender chooses who can
  // claim the link: anyone with it (null) or one X account (the handle typed). On styx.cash itself the link stays free
  const lockable = !toStyx && !!integrator.xLock && !!wallet?.xLock;
  const [lockTo, setLockTo] = useState<string | null>(null);
  // why a locked send did not start (said, nothing paid): a handle X does not know, X out of reach, the lock off
  const [lockProblem, setLockProblem] = useState<string | null>(null);
  const [locking, setLocking] = useState(false);
  // the lock the worker stored for this handle, until its payment leaves: a retry after a failed send pays with it
  // (no second put), and sends the dummy in its place so the count of sealed POSTs stays one per click
  const held = useRef<{ handle: string; draft: LockDraftView } | null>(null);
  // r2 and r5 (2026-10-17): set BEFORE the state leaves "idle", so nothing cancels the prepared payment a send is using
  const sending = useRef(false);
  // a new proof after a failed send, on "Try again"
  const [attempt, setAttempt] = useState(0);
  // Cancel is this request's last word to the partner (a later "sent" never reaches it): the payment ends here, so no
  // later click pays what the partner was told was cancelled (verify6-2026-10-17)
  const [userCancelled, setUserCancelled] = useState(false);
  // the first-party step, asked per session and asked again whenever what is missing changes (framedesign-2026-10-20:
  // the founder lowered the amount in the partner's card and the open tab still asked for the old one): what it was last
  // asked, and the open request of this balance, made once per session
  const asked = useRef<{ session: FrameKeySession; want: bigint | null; request: string | null; making: boolean } | null>(null);
  // the tab may close by itself: look again every 2 s while there is one
  useEffect(() => {
    if (!session) return;
    const timer = setInterval(() => setTick((n) => n + 1), 2_000);
    return () => clearInterval(timer);
  }, [session]);
  const covered = short === 0n || maturing >= short;
  // the funds on their way: the tab is open, or it said its payment left and closed (lisavideo f2); no Top up then
  const landing = !!session && (session.alive() || session.funded());
  // what a top-up must add: at least the shortfall, never under the smallest note; beyond one note no top-up adds it
  // (the payment of the user's balance into this one makes one note): said here, nothing asked (the tab drops such an ask)
  const least = params?.V_min ?? 0n;
  const want = covered ? null : short > least ? short : least;
  const cap = params?.C_note ?? 0n;
  const tooBig = want !== null && cap > 0n && want > cap;
  useEffect(() => {
    if (userCancelled || !wallet || !session || !session.alive()) return;
    const prev = asked.current?.session === session ? asked.current : null;
    if (prev && prev.want === want) return;
    if (tooBig) return;
    asked.current = { session, want, request: prev?.request ?? null, making: prev?.making ?? false };
    if (want === null) return session.fund(null);
    if (asked.current.request) return session.fund({ request: asked.current.request, min: want });
    // the request being made asks with the latest amount when it comes
    if (asked.current.making) return;
    asked.current.making = true;
    // an open request of this balance (sdkux-2026-10-17): the user chooses in the tab how much to add, at least what
    // is missing
    void wallet.createRequest({}).then(
      (r) => {
        const a = asked.current;
        if (!a || a.session !== session) return;
        [a.request, a.making] = [r.text, false];
        if (a.want !== null) session.fund({ request: r.text, min: a.want });
      },
      () => session.fund(null),
    );
  }, [wallet, session, want, tooBig, userCancelled]);

  // the proof starts as soon as the balance covers it (D-V19 reading (b)): the click only submits
  useEffect(() => {
    // (correctness review M2: the held line is this plan's, never the last plan's: an amount that no longer plans, a
    // wallet that went or a failure takes it away)
    if (!sending.current) setHeldHere(false);
    if (!wallet || !check.ok || sending.current || userCancelled) return;
    let cancelled = false;
    let pp: PreparedPayment | null = null;
    try {
      const planned = check.lamports;
      const plan = wallet.planPayment({ to: payee, amountLamports: planned, source: "v2-balance" });
      if (plan.route.route !== "v2") throw new Error("route");
      const held = !!moneyHeld(plan);
      setHeldHere(held);
      if (held) return;
      void wallet.prepare(plan).then(
        (p) => {
          if (cancelled) return p.cancel();
          pp = p;
          preparedFor.current = planned;
          setPrepared(p);
        },
        (e) => !cancelled && setState({ phase: "failed", reason: t(errorKey(said(e, "proof"), "generic")) }),
      );
    } catch (e) {
      setHeldHere(false);
      setState({ phase: "failed", reason: t(errorKey(said(e, "plan"), "generic")) });
    }
    return () => {
      cancelled = true;
      // a prepared payment a send has taken is the send's own: cancelling it here left r2's and r5's click with no
      // outcome (the effect ran again when the state left "idle", and its clean-up cancelled the proof being sent)
      if (pp && !sending.current) pp.cancel();
      if (!sending.current) {
        preparedFor.current = null;
        setPrepared(null);
      }
    };
    // re-planned only when the payment, the balance's readiness or a retry changes; never when a send starts
  }, [wallet, check.ok, check.ok ? check.lamports : 0n, attempt, userCancelled]);

  // every click ends in something seen: the link, a stage, or a line saying why not
  async function pay() {
    // the ref, not the state: a second click in the same batch still reads this draw's "idle" (verify6 probe P1)
    if (sending.current || state.phase !== "idle" || userCancelled) return;
    // no proof yet, a proof for another amount than the one asked now (an update just landed), or a press the gate
    // does not take: refused and said, never paid at either amount
    if (!wallet || !prepared || preparedFor.current === null || preparedFor.current !== wanted.current) return setRefused(true);
    // a locked send names an X account X could know (1 to 15 letters, digits or _), else nothing starts
    const handle = lockable && lockTo !== null ? normalizeHandle(lockTo) : null;
    if (lockable && lockTo !== null && !handle) return setLockProblem(t("xlock.frame.handleWrong"));
    if (!gate.accepts()) return setRefused(true);
    setRefused(false);
    setLockProblem(null);
    sending.current = true;
    // from here on the amount is the one sent: a later update is ignored (rule d)
    if (guard) guard.current.locked = true;
    setState({ phase: "sending" });
    try {
      let draft: LockDraftView | null = null;
      if (handle) {
        if (held.current?.handle === handle) {
          draft = held.current.draft;
          await wallet.xLockDummy?.();
        } else {
          // the lock BEFORE the payment: an account X does not know, or no lock now, pays nothing
          setLocking(true);
          const l = await wallet.xLock!({ integrator: integrator.id, handle }).finally(() => setLocking(false));
          if (l.outcome !== "stored" || !l.draft) {
            sending.current = false;
            setState({ phase: "idle" });
            return setLockProblem(
              l.outcome === "unknown-account" ? t("xlock.frame.unknown").replace("{handle}", handle) : t(l.outcome === "busy" ? "xlock.frame.busy" : "xlock.frame.notNow"),
            );
          }
          held.current = { handle, draft: l.draft };
          draft = l.draft;
        }
      } else if (!toStyx && integrator.xLock) {
        // a free link at an integrator that offers the lock: the dummy lock POST, at the same moment as a put
        await wallet.xLockDummy?.();
      }
      const r = await wallet.send(prepared, { mode: "immediate", ...(draft ? { xLock: draft } : {}) });
      if (!toStyx && !r.claimLink) throw new Error("no link");
      if (draft && handle) {
        held.current = null;
        // the locked text only: never the free link of a locked send (no locked text, no link shown)
        setState({ phase: "sent", link: null, locked: { text: r.lockedLink ?? null, handle } });
      } else setState({ phase: "sent", link: toStyx ? null : (r.claimLink ?? null) });
      tell("sent");
    } catch (e) {
      // said here with "Try again"; the partner hears an outcome only when the user ends it (sent, cancelled, closed)
      setState({ phase: "failed", reason: t(errorKey(said(e, "send"), "sendGeneric")) });
    }
  }
  function retry() {
    sending.current = false;
    setPrepared(null);
    setState({ phase: "idle" });
    setAttempt((n) => n + 1);
  }
  function cancel() {
    if (guard) guard.current.locked = true;
    setUserCancelled(true);
    tell("cancelled");
  }
  const over = state.phase === "sent" || userCancelled;
  useEffect(() => {
    if (over) onEnded?.();
  }, [over, onEnded]);
  // an amount this balance could never pay as asked (under V_min, over the note cap): said, never a confirm that
  // does not wake (verify6 I5)
  const amountWrong =
    !check.ok && check.reason !== "overBalance" && check.reason !== "empty"
      ? t(!toStyx && check.reason === "belowMin" ? "v2.send.linkBelowMin" : `v2.send.${check.reason}`).replace("{min}", formatSol(minPay))
      : null;


  if (state.phase === "sent")
    return state.locked ? (
      <LockedShare integrator={integrator} text={state.locked.text} handle={state.locked.handle} />
    ) : state.link ? (
      <LinkShare integrator={integrator} link={state.link} amount={amount} />
    ) : inline ? (
      <Block
        data-testid="embed-paid"
        top={
          <Top>
            <Figure amount={showSol(amount)} sub={<Said text={t("v2.embed.paidSub")} ok />} />
          </Top>
        }
        action={<DoneButton primary />}
        line={<p className="embed-line embed-quiet">{t("v2.embed.paidShort")}</p>}
      />
    ) : (
      <div className="card space-y-2 p-4" data-testid="embed-paid">
        <p className="text-sm text-p01-text">{t("v2.embed.paidTitle")}</p>
        <p className="text-xs text-p01-text-muted">{t("v2.embed.paidBody").replace("{name}", integrator.name)}</p>
      </div>
    );
  if (userCancelled)
    return inline ? (
      <Block
        data-testid="embed-cancelled"
        top={
          <Top>
            <Figure amount={showSol(amount)} sub={<Said text={t("v2.embed.cancelledSub")} />} />
          </Top>
        }
        action={<DoneButton primary />}
        line={
          <p className="embed-line embed-quiet" title={t("v2.embed.cancelledBody").replace("{name}", integrator.name)}>
            {t("v2.embed.cancelledShort")}
          </p>
        }
      />
    ) : (
      <div className="card space-y-2 p-4" data-testid="embed-cancelled">
        <p className="text-sm text-p01-text">{t("v2.embed.cancelledTitle")}</p>
        <p className="text-xs text-p01-text-muted">{t("v2.embed.cancelledBody").replace("{name}", integrator.name)}</p>
      </div>
    );
  const shown = typeof lamports === "bigint" ? formatSol(lamports) : amount;
  // not ready to pay (no proof for this amount yet, or the gate not awake): drawn as off, yet a click is still heard,
  // refused and said, so that a click right after an amount update is never silently swallowed (rule c)
  const off = !prepared || !gate.armed;
  // the lead 2026-10-18: change too small to keep (under V_min, pool-core vjs.ts planVjs) is given up; said before the
  // click, as /app's Send says it (v2-abandon), inside the frame only: the partner hears nothing of it
  const abandon = prepared?.plan?.abandonLamports ?? 0n;
  const abandonLine = abandon > 0n && (
    <p className="text-xs text-p01-yellow" data-testid="embed-abandon">
      {t("v2.send.abandon").replace("{amount}", formatSol(abandon))}
    </p>
  );
  // the page keeps this frame from paying (the browser says it is fully in view yet not visible as drawn, for 2 s): said,
  // with the same payment on styx.cash in a new tab of its own; the partner hears nothing of it
  const stuck = gate.covered && state.phase === "idle";
  const heldOut = heldHere && state.phase === "idle" && (
    <a
      href={intentUrl(window.location.origin, toStyx ? { mode: "send", amount: shown, to: payee.text } : { mode: "link", amount: shown })}
      target="_blank"
      rel="noopener noreferrer"
      className={inline ? "btn-secondary flex w-full items-center justify-center" : "btn-secondary block w-full text-center"}
      title={inline ? t("hold.frame.heldLong") : undefined}
      data-testid="embed-held-out"
    >
      {t("hold.frame.open")}
    </a>
  );
  const out = stuck && (
    <a
      href={intentUrl(window.location.origin, toStyx ? { mode: "send", amount: shown, to: payee.text } : { mode: "link", amount: shown })}
      target="_blank"
      rel="noopener noreferrer"
      className={inline ? "btn-secondary flex w-full items-center justify-center" : "btn-secondary block w-full text-center"}
      title={inline ? t("v2.embed.coveredOut") : undefined}
      data-testid="embed-covered-out"
    >
      {t(inline ? "v2.embed.coveredOutShort" : "v2.embed.coveredOut")}
    </a>
  );
  const stuckLine = stuck && (
    <p className={WARN} role="status" data-testid="embed-covered">
      {t("v2.embed.covered")}
    </p>
  );
  const lockChoice = lockable && (
    <XLockChoice
      lockTo={lockTo}
      onChange={(v) => {
        setLockTo(v);
        setLockProblem(null);
      }}
      disabled={state.phase !== "idle"}
      compact={inline}
    />
  );
  if (inline) {
    // framedesign-2026-10-20 (founder): the amount large and the fee small, ONE action (Pay, Top up, Try again or the
    // way out), ONE line, then the balance, the links and Cancel. The line says what happens now, else what protects
    // the payer (who can claim the link, and for how long, or who receives it); the longer words are its tooltip
    let line: ReactNode = toStyx ? (
      <span data-testid="embed-recipient">{t(payee.kind === "request" ? "v2.embed.toRequest" : "v2.embed.toAddress").replace("{tail}", payee.text.slice(-8))}</span>
    ) : (
      t(lockTo !== null && lockable ? "xlock.frame.xLine" : "v2.embed.linkShort").replace("{name}", integrator.name)
    );
    let full: string | undefined = t(lockTo !== null && lockable ? "xlock.frame.xLine" : toStyx ? "v2.embed.sendLine" : "v2.embed.linkLine").replace("{name}", integrator.name);
    let [tone, testid] = ["embed-quiet", "embed-line"];
    // founder 2026-10-20: the ferryman for a deposit on its way (the funding tab open) and a claim, no other wait
    let wait = false;
    if (state.phase === "failed") [line, tone, testid] = [t("v2.embed.failed").replace("{reason}", state.reason), "text-p01-red", "embed-failed"];
    else if (lockProblem) [line, tone, testid] = [lockProblem, "text-p01-yellow", "embed-lock-problem"];
    else if (locking) line = t("xlock.frame.locking");
    else if (heldHere) [line, tone, testid, full] = [t("hold.frame.held"), "text-p01-yellow", "embed-held", t("hold.frame.heldLong")];
    else if (stuck) [line, tone, testid, full] = [t("v2.embed.coveredShort"), "text-p01-yellow", "embed-covered", t("v2.embed.covered")];
    else if (refused) [line, tone, testid] = [t("v2.embed.gateAgain"), "text-p01-yellow", "embed-gate-again"];
    else if (amountWrong) [line, tone] = [amountWrong, "text-p01-yellow"];
    else if (tooBig) [line, tone] = [t("v2.embed.tooBig").replace("{diff}", formatSol(want! - cap)), "text-p01-yellow"];
    else if (!covered) [line, wait] = landing ? [t("v2.embed.fundWaitingShort"), true] : [t("v2.embed.missing").replace("{amount}", formatSol(short)), false];
    else if (check.ok && !prepared && state.phase === "idle") line = t("v2.embed.provingShort");
    else if (prepared && !gate.armed && state.phase === "idle") line = t("v2.embed.gateShort");
    // change given up: said in the line before the click, once the button is awake (the lead 2026-10-18)
    else if (abandon > 0n) [line, tone, testid] = [t("v2.send.abandon").replace("{amount}", formatSol(abandon)), "text-p01-yellow", "embed-abandon"];
    const lineEl = (
      <p className={`embed-line ${tone}${wait ? " embed-wait" : ""}`} role="status" title={testid === "embed-line" || testid === "embed-covered" || testid === "embed-held" ? full : typeof line === "string" ? line : undefined} data-testid={testid}>
        {wait ? <Waiting text={line} /> : line}
      </p>
    );
    // the same light styx.cash tab, opened again: it pays what is missing, then closes; it shows the line itself
    const funding = !covered && !landing && !tooBig;
    const action = funding ? (
      <FRAME_KEY.Setup integrator={integrator} fundOnly compact hint={lineEl} onWords={(_w, s) => onSession(s)} />
    ) : heldHere && state.phase === "idle" ? (
      heldOut
    ) : stuck ? (
      out
    ) : state.phase === "failed" ? (
      <button type="button" className={PRIMARY} onClick={retry} data-testid="embed-retry">
        {t("v2.pairPage.fundAgain")}
      </button>
    ) : (
      <button
        type="button"
        className={`${PRIMARY} ${off ? "cursor-not-allowed opacity-50" : ""}`}
        disabled={state.phase !== "idle"}
        aria-disabled={off}
        onPointerDown={gate.press}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && gate.press()}
        onClick={() => void pay()}
        data-testid="embed-confirm"
        data-gate={refused ? "refused" : gate.armed ? "armed" : "waiting"}
      >
        {state.phase === "sending" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {state.phase === "sending" ? t("v2.embed.sending") : t("v2.embed.payPrivately")}
      </button>
    );
    return (
      <Block
        ref={card}
        data-testid="embed-link"
        top={
          <Top>
            <Figure amount={shown} sub={t("v2.embed.feeShort").replace("{fee}", formatSol(fee))} />
          </Top>
        }
        action={
          <>
            {lockChoice}
            {action}
          </>
        }
        line={funding ? null : lineEl}
        foot={
          <>
            <span className="min-w-0 truncate" title={t("v2.embed.balance").replace("{name}", integrator.name).replace("{amount}", formatSol(ready))} data-testid="embed-balance">
              {t("v2.embed.balanceShort").replace("{amount}", formatSol(ready))}
              {maturing > 0n && ` ${t("v2.embed.arrivingShort").replace("{amount}", formatSol(maturing))}`}
            </span>
            <span className="flex shrink-0 items-center gap-3">
              {state.phase !== "sending" && slots.withdraw}
              {slots.links}
              {state.phase !== "sending" && (
                <button type="button" className="embed-textlink" onClick={cancel} data-testid="embed-cancel">
                  {t("v2.embed.cancel")}
                </button>
              )}
            </span>
          </>
        }
      />
    );
  }
  return (
    <div ref={card} className={cardClass} data-testid="embed-link">
      <p className="text-sm text-p01-text">{t(toStyx ? "v2.embed.sendTitle" : "v2.embed.linkTitle").replace("{amount}", shown)}</p>
      {toStyx && (
        <p className="break-all font-mono text-xs text-p01-text" data-testid="embed-recipient">
          {t(payee.kind === "request" ? "v2.embed.toRequest" : "v2.embed.toAddress").replace("{tail}", payee.text.slice(-8))}
        </p>
      )}
      <p className="text-xs text-p01-text-muted" data-testid="embed-balance">
        {t("v2.embed.balance").replace("{name}", integrator.name).replace("{amount}", formatSol(ready))}
      </p>
      {maturing > 0n && <p className="text-xs text-p01-text-muted">{t("v2.embed.maturing").replace("{amount}", formatSol(maturing))}</p>}
      {lockChoice}
      <p className={WARN}>{t(lockTo !== null && lockable ? "xlock.frame.xLine" : toStyx ? "v2.embed.sendLine" : "v2.embed.linkLine").replace("{name}", integrator.name)}</p>
      <p className="text-xs text-p01-text-dim">{t("v2.embed.fee").replace("{fee}", formatSol(fee))}</p>
      {abandonLine}
      {lockProblem && (
        <p className="text-xs text-p01-yellow" role="status" data-testid="embed-lock-problem">
          {lockProblem}
        </p>
      )}
      {locking && <Busy text={t("xlock.frame.locking")} />}
      {amountWrong && <p className={WARN}>{amountWrong}</p>}
      {tooBig && (
        <p className={WARN} data-testid="embed-too-big">
          {t("v2.embed.tooBig").replace("{diff}", formatSol(want! - cap))}
        </p>
      )}
      {!covered && !tooBig && (
        <div className="space-y-2" data-testid="embed-fund">
          <p className="text-xs text-p01-text-muted">{t("v2.embed.fundLine").replace("{amount}", formatSol(short))}</p>
          {landing ? (
            <p className="text-xs text-p01-text-muted">{t("v2.embed.fundWaiting")}</p>
          ) : (
            // the same light styx.cash tab, opened again: it pays what is missing, then closes
            <FRAME_KEY.Setup integrator={integrator} fundOnly onWords={(_w, s) => onSession(s)} />
          )}
        </div>
      )}
      {heldHere && state.phase === "idle" && (
        <p className={WARN} role="status" data-testid="embed-held">
          {t("hold.frame.heldLong")}
        </p>
      )}
      {heldOut && !inline && heldOut}
      {check.ok && !prepared && !heldHere && state.phase === "idle" && <Busy text={t("v2.embed.proving")} />}
      {state.phase === "failed" && (
        <div className="space-y-2" data-testid="embed-failed">
          <p className="text-sm text-p01-red">{t("v2.embed.failed").replace("{reason}", state.reason)}</p>
          <button type="button" className="btn-secondary w-full" onClick={retry} data-testid="embed-retry">
            {t("v2.pairPage.fundAgain")}
          </button>
        </div>
      )}
      <button
        type="button"
        className={`${PRIMARY} ${off ? "cursor-not-allowed opacity-50" : ""}`}
        disabled={state.phase !== "idle"}
        aria-disabled={off}
        onPointerDown={gate.press}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && gate.press()}
        onClick={() => void pay()}
        data-testid="embed-confirm"
        data-gate={refused ? "refused" : gate.armed ? "armed" : "waiting"}
      >
        {state.phase === "sending" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {state.phase === "sending" ? t("v2.embed.sending") : t(toStyx ? "v2.embed.confirmSend" : "v2.embed.confirm").replace("{amount}", shown)}
      </button>
      {stuckLine}
      {out}
      {!gate.armed && !stuck && <p className="text-xs text-p01-text-dim">{t("v2.embed.gate")}</p>}
      {refused && (
        <p className="text-xs text-p01-yellow" role="status" data-testid="embed-gate-again">
          {t("v2.embed.gateAgain")}
        </p>
      )}
      {state.phase !== "sending" && (
        <button
          type="button"
          className="btn-secondary w-full"
          onClick={cancel}
          data-testid="embed-cancel"
        >
          {t("v2.embed.cancel")}
        </button>
      )}
    </div>
  );
}

/**
 * xlock2-2026-10-18: the short link of a claim link's (or a locked link's) text, put once: "making" until the worker
 * answered, then "made" with its URL or "failed"; `again` puts it again. Devnet r1 found the free link shown in its
 * full styx.cash form while its short link was still being put (about 0.3 s), so a quick Copy took a long link of
 * another shape than the locked one's: both now wait for theirs.
 */
function useMadeLink(text: string | null) {
  const { wallet } = usePayV2();
  const [made, setMade] = useState<{ phase: "making" } | { phase: "made"; url: string } | { phase: "failed" }>({ phase: "making" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!text || !wallet?.shortLink) return setMade({ phase: "failed" });
    let live = true;
    setMade({ phase: "making" });
    wallet.shortLink("claim", text).then(
      (u) => live && setMade(u ? { phase: "made", url: u } : { phase: "failed" }),
      () => live && setMade({ phase: "failed" }),
    );
    return () => {
      live = false;
    };
  }, [wallet, text, attempt]);
  return { made, again: () => setAttempt((n) => n + 1) };
}

/**
 * The link, inside the frame only: its short form on this integrator's own claim page when it has one (the same
 * secret; <origin>/r#<s>), else on styx.cash; the full styx.cash link only when no short link could be made, never
 * while it is being made.
 */
function LinkShare({ integrator, link, amount }: { integrator: Integrator; link: string; amount: string }) {
  const t = useT();
  const inline = useContext(Inline);
  const { made } = useMadeLink(link);
  const origin = window.location.origin;
  if (made.phase === "making")
    return inline ? (
      <Block
        data-testid="embed-sent-making"
        top={
          <Top>
            <Figure amount={showSol(amount)} sub={<Said text={t("v2.embed.paidSub")} ok />} />
          </Top>
        }
        action={<Skeleton text={t("v2.embed.makingLink")} />}
        line={<p className="embed-line" />}
      />
    ) : (
      <div className="card space-y-2 p-4" data-testid="embed-sent-making">
        <p className="text-sm text-p01-text">{t("v2.embed.sentTitle")}</p>
        <Busy text={t("v2.embed.makingLink")} />
      </div>
    );
  const short = made.phase === "made" ? made.url : null;
  const secret = short ? short.slice(short.indexOf("#") + 1) : null;
  const url = secret ? `${claimPageBase(integrator, origin)}#${secret}` : claimShareUrl(link, origin);
  // founder 2026-10-17: the partner's claim page first; the styx.cash form of the same secret as a quiet alternative
  const styxUrl = secret && integrator.claimOrigin ? `${origin}/r#${secret}` : null;
  // founder 2026-10-17: Copy takes a short message with the link, nothing about the sender; written to the clipboard
  // from inside this frame (allow="clipboard-write"), never handed to the partner page
  const lamports = toLamports(amount);
  const template = t("v2.embed.copyMessage").replace("{amount}", typeof lamports === "bigint" ? formatSol(lamports) : amount);
  const message = claimShareMessage(template, url);
  return (
    <SharedLink
      url={url}
      message={message}
      shareText={claimShareMessage(template, "").trim()}
      styxUrl={styxUrl}
      title={t("v2.embed.sentTitle")}
      body={t("v2.embed.sentBody").replace("{name}", integrator.name)}
      amount={amount}
    />
  );
}

/**
 * xlock2-2026-10-18: a link payment locked to one X account, inside the frame only. Its short link alone (the locked
 * text's, never the free claim link: no short link, no link shown, said with a way to try again), on this integrator's
 * claim page when it has one; the Copy message names no amount (the locked link hides it from whoever reads the link).
 */
function LockedShare({ integrator, text, handle }: { integrator: Integrator; text: string | null; handle: string }) {
  const t = useT();
  const inline = useContext(Inline);
  const { made, again } = useMadeLink(text);
  const origin = window.location.origin;
  if (made.phase !== "made" && inline)
    return (
      <Block
        data-testid="embed-sent-locked"
        top={
          <Top>
            <p className="embed-title truncate" title={t("xlock.frame.sentTitle").replace("{handle}", handle)}>
              {t("xlock.frame.sentTitle").replace("{handle}", handle)}
            </p>
          </Top>
        }
        action={
          made.phase === "making" ? (
            <Skeleton text={t("xlock.frame.making")} />
          ) : (
            <button type="button" className={PRIMARY} onClick={again} data-testid="embed-locked-again">
              {t("xlock.frame.linkAgain")}
            </button>
          )
        }
        line={
          made.phase === "making" ? (
            <p className="embed-line" />
          ) : (
            <p className="embed-line text-p01-yellow" role="status" title={t("xlock.frame.linkFailed")} data-testid="embed-locked-failed">
              {t("xlock.frame.linkFailed")}
            </p>
          )
        }
        foot={
          <>
            <span />
            <DoneButton />
          </>
        }
      />
    );
  if (made.phase !== "made")
    return (
      <div className="card space-y-2 p-4" data-testid="embed-sent-locked">
        <p className="text-sm text-p01-text">{t("xlock.frame.sentTitle").replace("{handle}", handle)}</p>
        {made.phase === "making" ? (
          <Busy text={t("xlock.frame.making")} />
        ) : (
          <>
            <p className="text-xs text-p01-yellow" role="status" data-testid="embed-locked-failed">
              {t("xlock.frame.linkFailed")}
            </p>
            <button type="button" className="btn-secondary w-full" onClick={again} data-testid="embed-locked-again">
              {t("xlock.frame.linkAgain")}
            </button>
          </>
        )}
      </div>
    );
  const secret = made.url.slice(made.url.indexOf("#") + 1);
  const url = `${claimPageBase(integrator, origin)}#${secret}`;
  const template = t("xlock.frame.copyMessage");
  return (
    <SharedLink
      url={url}
      message={claimShareMessage(template, url)}
      shareText={claimShareMessage(template, "").trim()}
      styxUrl={integrator.claimOrigin ? `${origin}/r#${secret}` : null}
      title={t("xlock.frame.sentTitle").replace("{handle}", handle)}
      body={t("xlock.frame.sentAgain")}
      locked
    />
  );
}

/** The link and its buttons (Copy with the message, Share, the styx.cash form): the free and the locked link alike. */
function SharedLink(props: { url: string; message: string; shareText: string; styxUrl: string | null; title: string; body: string; amount?: string; locked?: boolean }) {
  const { url, message, shareText, styxUrl, title, body, amount, locked } = props;
  const t = useT();
  const inline = useContext(Inline);
  const slots = useContext(InlineSlots);
  const [copied, setCopied] = useState(false);
  const [styxCopied, setStyxCopied] = useState(false);
  // devnet r2: a page whose permissions keep the clipboard from this frame rejects the write; the frame then says so
  // and shows the whole link to select, never a Copy that silently did nothing
  const [copyFailed, setCopyFailed] = useState(false);
  const copy = () => {
    const w = navigator.clipboard?.writeText(message);
    if (!w) return setCopyFailed(true);
    void w.then(
      () => {
        setCopied(true);
        setCopyFailed(false);
      },
      () => setCopyFailed(true),
    );
  };
  const blocked = copyFailed && (
    <p className="text-xs text-p01-yellow" role="status" data-testid="embed-copy-failed">
      {t("v2.embed.copyFailed")}
    </p>
  );
  const share = () => void navigator.share({ text: shareText, url }).catch(() => undefined);
  const canShare = typeof navigator.share === "function";
  const lineKey = locked ? "xlock.frame.lockedNote" : "v2.embed.linkLine";
  // framedesign-2026-10-20 (founder): the link in a well, "Copy link" the one button, Share as an icon; one line, the
  // claim-link warning that protects the payer; the styx.cash form and "Done" small in the foot
  if (inline)
    return (
      <Block
        data-testid="embed-sent"
        data-locked={locked ? "1" : undefined}
        top={
          <Top>
            {amount ? (
              <Figure amount={showSol(amount)} sub={<Said text={t("v2.embed.linkReady")} ok />} />
            ) : (
              <p className="embed-title truncate" title={title}>
                {title}
              </p>
            )}
          </Top>
        }
        action={
          <div className="flex gap-2">
            {/* a blocked Copy (devnet r2): the whole link, selected in one click, scrolls in its well */}
            <p className={`embed-field ${copyFailed ? "overflow-x-auto" : ""}`} title={url}>
              <span className={copyFailed ? "select-all whitespace-nowrap" : "truncate"} data-testid="embed-link-url" data-amount={amount}>
                {url}
              </span>
            </p>
            {canShare && (
              <button type="button" className="embed-icon" onClick={share} aria-label={t("v2.embed.share")} title={t("v2.embed.share")} data-testid="embed-share">
                <Share2 className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
            <button type="button" className="btn-primary flex shrink-0 items-center justify-center" onClick={copy} data-testid="embed-copy">
              {copied ? t("v2.embed.copied") : t("v2.embed.copyLink")}
            </button>
          </div>
        }
        line={
          copyFailed ? (
            <p className="embed-line text-p01-yellow" role="status" data-testid="embed-copy-failed">
              {t("v2.embed.copyBlocked")}
            </p>
          ) : (
            <p className="embed-line embed-quiet" title={locked ? undefined : t(lineKey)}>
              {t(locked ? lineKey : "v2.embed.linkShort")}
            </p>
          )
        }
        foot={
          <>
            <span className="min-w-0 truncate">
              {styxUrl && (
                <button
                  type="button"
                  className="embed-textlink"
                  title={t("v2.embed.styxLinkTitle")}
                  onClick={() => void navigator.clipboard?.writeText(styxUrl).then(() => setStyxCopied(true))}
                  data-testid="embed-copy-styx"
                >
                  {styxCopied ? t("v2.embed.copied") : t("v2.embed.styxLinkShort")}
                </button>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-3">
              {slots.links}
              <DoneButton />
            </span>
          </>
        }
      />
    );
  return (
    <div className="card space-y-3 p-4" data-testid="embed-sent" data-locked={locked ? "1" : undefined}>
      <p className="text-sm text-p01-text">{title}</p>
      <p className="text-xs text-p01-text-muted">{body}</p>
      <p className="select-all break-all font-mono text-xs text-p01-text" data-testid="embed-link-url" data-amount={amount}>
        {url}
      </p>
      {blocked}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={copy} data-testid="embed-copy">
          {copied ? t("v2.embed.copied") : t("v2.embed.copy")}
        </button>
        {canShare && (
          <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={share} data-testid="embed-share">
            {t("v2.embed.share")}
          </button>
        )}
      </div>
      {styxUrl && (
        <p className="text-xs text-p01-text-dim">
          {t("v2.embed.styxLink")}{" "}
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => void navigator.clipboard?.writeText(styxUrl).then(() => setStyxCopied(true))}
            data-testid="embed-copy-styx"
          >
            {styxCopied ? t("v2.embed.copied") : t("v2.embed.copyStyx")}
          </button>
        </p>
      )}
      <p className={WARN}>{t(lineKey)}</p>
    </div>
  );
}

/** xlock2-2026-10-18: who can claim the link, anyone with it or one X account, and that account's handle */
function XLockChoice({ lockTo, onChange, disabled, compact }: { lockTo: string | null; onChange: (v: string | null) => void; disabled: boolean; compact: boolean }) {
  const t = useT();
  // framedesign-2026-10-20: inline, one row of the block (its own extra height, INLINE_LOCK_REM): the choice, or the
  // handle with a way back to "anyone with the link"
  if (compact)
    return (
      <div className="flex h-7 gap-1.5" data-testid="embed-lock-choice">
        {lockTo === null ? (
          <div className="flex flex-1 gap-1.5" role="radiogroup" aria-label={t("xlock.frame.choice")}>
            <button type="button" role="radio" aria-checked="true" className="embed-pill" disabled={disabled} onClick={() => onChange(null)} data-testid="embed-lock-free">
              {t("xlock.frame.choiceFree")}
            </button>
            <button type="button" role="radio" aria-checked="false" className="embed-pill" disabled={disabled} onClick={() => onChange("")} data-testid="embed-lock-x">
              {t("xlock.frame.choiceX")}
            </button>
          </div>
        ) : (
          <>
            <input
              className="embed-field h-7 bg-transparent outline-none"
              aria-label={t("xlock.frame.handleLabel")}
              placeholder={t("xlock.frame.handlePlaceholder")}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={16}
              value={lockTo}
              disabled={disabled}
              onChange={(e) => onChange(e.target.value)}
              data-testid="embed-lock-handle"
            />
            <button
              type="button"
              className="embed-icon h-7 w-7"
              aria-label={t("xlock.frame.choiceFree")}
              title={t("xlock.frame.choiceFree")}
              disabled={disabled}
              onClick={() => onChange(null)}
              data-testid="embed-lock-free"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    );
  const pill = (on: boolean) =>
    `flex-1 rounded-md border px-2 py-1 text-xs ${on ? "border-p01-cyan text-p01-text" : "border-p01-border text-p01-text-muted"} disabled:opacity-50`;
  return (
    <div className="space-y-1.5" data-testid="embed-lock-choice">
      <div className="flex gap-1.5" role="radiogroup" aria-label={t("xlock.frame.choice")}>
        <button type="button" role="radio" aria-checked={lockTo === null} className={pill(lockTo === null)} disabled={disabled} onClick={() => onChange(null)} data-testid="embed-lock-free">
          {t("xlock.frame.choiceFree")}
        </button>
        <button type="button" role="radio" aria-checked={lockTo !== null} className={pill(lockTo !== null)} disabled={disabled} onClick={() => onChange(lockTo ?? "")} data-testid="embed-lock-x">
          {t("xlock.frame.choiceX")}
        </button>
      </div>
      {lockTo !== null && (
        <input
          className={compact ? "card w-full bg-p01-void px-3 py-1.5 font-mono text-xs text-p01-text outline-none placeholder:text-p01-text-dim focus:border-p01-cyan" : INPUT}
          aria-label={t("xlock.frame.handleLabel")}
          placeholder={t("xlock.frame.handlePlaceholder")}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={16}
          value={lockTo}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          data-testid="embed-lock-handle"
        />
      )}
    </div>
  );
}

/**
 * framedesign-2026-10-20 (founder ~15:10): this site's balance withdraws to the user's own wallet, through /app's own
 * withdrawal (the core's withdraw and exitDiluted) and every protection it keeps: the address is named the user's own
 * wallet (ownWallet), so the exit guard holds it for other withdrawals (point 84, 8 to 12 minutes after the click (OWN_EXIT_CAP_MIN/MAX_SECONDS), Stop while it
 * waits), an exact amount that could be matched to a received payment asks first and offers standard parts (points 58
 * and 63), and a wallet behind the user's deposits (its self-link, the frame's own record or the user's balance through
 * the styx.cash tab) asks first (point 54). One short line before any send, the rest in its tooltip. The destination
 * is pasted or comes from the tab, never from or into a URL; the partner page hears nothing of it.
 */
type WithdrawStep =
  | { step: "dest" }
  | { step: "confirm" }
  | { step: "waiting"; leavesBy: number | null }
  | { step: "sending" }
  | { step: "parts"; k: number; n: number }
  | { step: "done"; amount: bigint }
  | { step: "failed"; reason: string };

export function Withdraw({ integrator, onBack, preset }: { integrator: Integrator; onBack: () => void; preset?: bigint }) {
  const t = useT();
  const inline = useContext(Inline);
  const { wallet } = usePayV2();
  const [tick, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const params = useMemo(() => safe(() => wallet?.poolParams() ?? null), [wallet]);
  const bal = useMemo(() => safe(() => wallet?.balance() ?? null), [wallet, tick]);
  const fee = params?.F ?? 0n;
  const least = params?.V_exit ?? 0n;
  const ready = bal?.v2.ready ?? 0n;
  const arriving = bal ? bal.v2.maturing.reduce((s, n) => s + n.v, 0n) : 0n;
  // the most that can leave now: the ready balance less the fee, on the withdrawal grid
  const max = ready > fee ? ((ready - fee) / EXIT_GRID_LAMPORTS) * EXIT_GRID_LAMPORTS : 0n;
  const [dest, setDest] = useState<{ address: string; selfLink: SelfLinkKind | null } | null>(null);
  const [addressText, setAddressText] = useState("");
  const [badAddress, setBadAddress] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [amountText, setAmountText] = useState("");
  const [state, setState] = useState<WithdrawStep>({ step: "dest" });
  const [ok, setOk] = useState({ self: false, exact: false });
  const [stopped, setStopped] = useState(false);
  const ctl = useRef<AbortController | null>(null);
  const offTab = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      offTab.current?.();
      ctl.current?.abort();
    },
    [],
  );

  // the user's own wallet: every protection of the user's own withdrawal applies to it
  function choose(w: { address: string; selfLink: SelfLinkKind | null }) {
    const p = parseRecipient(w.address);
    if (!p || p.kind !== "address") return setBadAddress(true);
    wallet?.ownWallet?.(p.address);
    setDest({ address: p.address, selfLink: w.selfLink });
    setBadAddress(false);
    setOk({ self: false, exact: false });
    setStopped(false);
    // a claim to the wallet names its amount (it may still be arriving); else all that can leave now
    setAmountText(formatSol(preset !== undefined && preset > 0n ? preset : max));
    setState({ step: "confirm" });
  }
  function fromTab() {
    offTab.current?.();
    const r = openWalletTab(integrator, (w) => choose(w));
    if (r === "blocked") return setBlocked(true);
    setBlocked(false);
    offTab.current = r;
  }

  const check = checkFreeAmount(amountText, { spendable: ready, fee, min: least, grid: EXIT_GRID_LAMPORTS });
  // planned in an effect, never while drawing: the core's plan says its guard as an event, and every event draws
  // this again (devnet wd1: planned while drawing, it looped until React stopped the frame, error 301)
  const [planned, setPlanned] = useState<{ plan: PaymentPlan } | { error: string } | null>(null);
  const planKey = wallet && dest && check.ok && state.step === "confirm" ? `${dest.address}:${check.lamports}:${ready}` : null;
  useEffect(() => {
    if (!wallet || !dest || !planKey || !check.ok) return setPlanned(null);
    try {
      setPlanned({ plan: wallet.planPayment({ to: { kind: "address", address: dest.address }, amountLamports: check.lamports, source: "auto" }) });
    } catch (e) {
      setPlanned({ error: t(errorKey(said(e, "plan"), "generic")) });
    }
    // planned again when the payment, the balance or the step changes, never on the plan's own event
  }, [wallet, planKey]);
  const plan = planned && "plan" in planned ? planned.plan : null;
  // the self-link: this balance's own record, else the user's own balance's answer through the tab
  const selfLink = plan?.selfLink?.kind ?? dest?.selfLink ?? null;
  const needSelf = !!selfLink && !ok.self;
  const needExact = !needSelf && !!plan?.exactExit && !ok.exact;
  const parts = needExact && !!wallet?.exitDiluted && !!plan?.dilution && plan.dilution.pieces.length > 0;

  async function go() {
    if (!wallet?.withdraw || !dest || !plan || !check.ok || needSelf || needExact) return;
    const c = new AbortController();
    ctl.current = c;
    setStopped(false);
    setState({ step: "sending" });
    try {
      await wallet.withdraw({
        address: dest.address,
        amountLamports: check.lamports,
        confirmSelfLink: ok.self || undefined,
        confirmExactExit: ok.exact || undefined,
        signal: c.signal,
        onHold: (h) => setState({ step: "waiting", leavesBy: h.leavesBy }),
      });
      setState({ step: "done", amount: check.lamports });
    } catch (e) {
      if (c.signal.aborted) {
        setStopped(true);
        setState({ step: "confirm" });
      } else setState({ step: "failed", reason: t(errorKey(said(e, "send"), "sendGeneric")) });
    } finally {
      ctl.current = null;
    }
  }
  async function inParts() {
    if (!wallet?.exitDiluted || !dest || !plan?.dilution || !check.ok) return;
    const n = plan.dilution.pieces.length;
    setState({ step: "parts", k: 0, n });
    try {
      const r = await wallet.exitDiluted({
        address: dest.address,
        amountLamports: check.lamports,
        confirmSelfLink: ok.self || undefined,
        onPiece: (k) => setState({ step: "parts", k: k + 1, n }),
      });
      setState({ step: "done", amount: r.pieces.reduce((s, p) => s + p, 0n) });
    } catch (e) {
      setState({ step: "failed", reason: t(errorKey(said(e, "send"), "sendGeneric")) });
    }
  }

  const tail = dest ? dest.address.slice(-4) : "";
  const back = (
    <button type="button" className="embed-textlink" onClick={onBack} data-testid="embed-withdraw-back">
      {t("v2.embed.linksBack")}
    </button>
  );
  let top: ReactNode = <p className="embed-title truncate">{t("v2.embed.withdrawTitle")}</p>;
  let action: ReactNode = null;
  let line: ReactNode = null;
  let foot: ReactNode = (
    <>
      {back}
      <span className="truncate">{t("v2.embed.balanceShort").replace("{amount}", formatSol(ready))}</span>
    </>
  );
  const lineEl = (text: string, tone = "embed-quiet", testid = "embed-withdraw-line", title?: string) => (
    <p className={`embed-line ${tone}`} role="status" title={title} data-testid={testid}>
      {text}
    </p>
  );
  if (state.step === "dest") {
    const valid = (() => {
      const p = parseRecipient(addressText.trim());
      return !!p && p.kind === "address";
    })();
    action = (
      <div className="flex gap-2">
        <input
          className="embed-field bg-transparent outline-none"
          aria-label={t("v2.embed.withdrawAddress")}
          placeholder={t("v2.embed.withdrawAddress")}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={addressText}
          onChange={(e) => {
            setAddressText(e.target.value);
            setBadAddress(false);
          }}
          data-testid="embed-withdraw-address"
        />
        <button
          type="button"
          className="btn-primary flex shrink-0 items-center justify-center"
          onClick={() => (valid ? choose({ address: addressText.trim(), selfLink: null }) : setBadAddress(true))}
          data-testid="embed-withdraw-next"
        >
          {t("v2.embed.withdrawNext")}
        </button>
      </div>
    );
    line = badAddress
      ? lineEl(t("v2.embed.withdrawBadAddress"), "text-p01-yellow", "embed-withdraw-bad")
      : blocked
        ? lineEl(t("v2.embed.tabBlocked"), "text-p01-yellow")
        : max < least
          ? lineEl(t(arriving > 0n || preset !== undefined ? "v2.embed.withdrawArriving" : "v2.embed.withdrawNone"))
          : lineEl(t("v2.embed.withdrawHint"));
    foot = (
      <>
        {back}
        <button type="button" className="embed-textlink" title={t("v2.embed.withdrawMyWalletTitle")} onClick={fromTab} data-testid="embed-withdraw-tab">
          {t("v2.embed.withdrawMyWallet")}
        </button>
      </>
    );
  } else if (state.step === "confirm") {
    top = <p className="embed-title truncate">{t("v2.embed.withdrawTo").replace("{tail}", tail)}</p>;
    const amountField = (
      <input
        className="embed-field bg-transparent outline-none"
        inputMode="decimal"
        aria-label={t("v2.pairPage.fundAmount")}
        value={amountText}
        onChange={(e) => setAmountText(e.target.value)}
        data-testid="embed-withdraw-amount"
      />
    );
    const primary = (label: string, onClick: () => void, testid: string, disabled = false) => (
      <button type="button" className="btn-primary flex shrink-0 items-center justify-center disabled:cursor-not-allowed disabled:opacity-50" onClick={onClick} disabled={disabled} data-testid={testid}>
        {label}
      </button>
    );
    // funds still arriving (a claim just made, its note maybe not seen yet: lisavideo r1c): said so, the button waits
    const asked = toLamports(amountText);
    const onItsWay = arriving > 0n || (preset !== undefined && typeof asked === "bigint" && asked <= preset);
    const amountWrong =
      !check.ok && check.reason === "overBalance" && onItsWay
        ? t("v2.embed.withdrawArriving")
        : !check.ok && check.reason !== "empty"
          ? t(`v2.send.${check.reason}`).replace("{min}", formatSol(least))
          : planned && "error" in planned
            ? planned.error
            : null;
    if (amountWrong) {
      action = (
        <div className="flex gap-2">
          {amountField}
          {primary(t("v2.embed.withdrawNext"), () => undefined, "embed-withdraw-go", true)}
        </div>
      );
      line = lineEl(amountWrong, "text-p01-yellow");
    } else if (needSelf) {
      action = (
        <div className="flex gap-2">
          {amountField}
          {primary(t("v2.embed.withdrawAnyway"), () => setOk((o) => ({ ...o, self: true })), "embed-withdraw-self")}
        </div>
      );
      const key = selfLink === "own-deposit-wallet" ? "v2.embed.withdrawSelfDeposit" : selfLink === "funder" ? "v2.embed.withdrawSelfFunder" : "v2.embed.withdrawSelfUnknown";
      line = lineEl(t(key), "text-p01-yellow", "embed-withdraw-self-line");
    } else if (needExact) {
      action = (
        <div className="flex gap-2">
          {amountField}
          {parts
            ? primary(t("v2.embed.withdrawParts"), () => void inParts(), "embed-withdraw-parts")
            : primary(t("v2.embed.withdrawAnyway"), () => setOk((o) => ({ ...o, exact: true })), "embed-withdraw-exact")}
        </div>
      );
      line = lineEl(t("v2.embed.withdrawExact"), "text-p01-yellow", "embed-withdraw-exact-line");
    } else if (moneyHeld(plan)) {
      // Part 5 (close-out item of part 4): a frame balance that holds a deposit of its own in its hold (rare: a frame
      // balance receives payments). The core refuses this withdrawal; until now the step still said "it may wait up
      // to 12 minutes" and failed at the click. It says that the withdrawal is held, with no count, and sends nothing
      action = (
        <div className="flex gap-2">
          {amountField}
          {primary(t("v2.embed.withdrawButton").replace("{amount}", check.ok ? formatSol(check.lamports) : "0"), () => undefined, "embed-withdraw-go", true)}
        </div>
      );
      line = lineEl(t("hold.frame.held"), "text-p01-yellow", "embed-withdraw-held", t("hold.frame.heldWithdraw"));
    } else {
      action = (
        <div className="flex gap-2">
          {amountField}
          {primary(t("v2.embed.withdrawButton").replace("{amount}", check.ok ? formatSol(check.lamports) : "0"), () => void go(), "embed-withdraw-go", !plan)}
        </div>
      );
      line = stopped
        ? lineEl(t("v2.embed.withdrawStopped"), "embed-quiet", "embed-withdraw-stopped")
        : lineEl(t("v2.embed.withdrawLine"), "embed-quiet", "embed-withdraw-line", t("v2.embed.withdrawLineTitle"));
    }
    foot = (
      <>
        {back}
        <span className="flex items-center gap-3">
          {needExact && parts && (
            <button type="button" className="embed-textlink" onClick={() => setOk((o) => ({ ...o, exact: true }))} data-testid="embed-withdraw-exact">
              {t("v2.embed.withdrawExactAnyway")}
            </button>
          )}
          <button
            type="button"
            className="embed-textlink"
            onClick={() => {
              setDest(null);
              setState({ step: "dest" });
            }}
            data-testid="embed-withdraw-other"
          >
            {t("v2.embed.withdrawOther")}
          </button>
        </span>
      </>
    );
  } else if (state.step === "waiting" || state.step === "sending" || state.step === "parts") {
    top = <p className="embed-title truncate">{t("v2.embed.withdrawTo").replace("{tail}", tail)}</p>;
    const time = state.step === "waiting" && state.leavesBy !== null ? new Date(state.leavesBy * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;
    action = (
      <Skeleton
        text={
          state.step === "parts"
            ? t("v2.embed.withdrawPart").replace("{k}", String(state.k + 1)).replace("{n}", String(state.n))
            : t(state.step === "waiting" ? "v2.embed.withdrawHold" : "v2.embed.sending")
        }
      />
    );
    line = time ? lineEl(t("v2.embed.withdrawWaiting").replace("{time}", time), "embed-quiet", "embed-withdraw-waiting") : <p className="embed-line" />;
    foot =
      state.step === "waiting" ? (
        <>
          <span />
          <button type="button" className="embed-textlink" onClick={() => ctl.current?.abort()} data-testid="embed-withdraw-stop">
            {t("v2.embed.withdrawStop")}
          </button>
        </>
      ) : null;
  } else if (state.step === "done") {
    top = <Figure amount={formatSol(state.amount)} sub={<Said text={t("v2.embed.withdrawDone")} ok />} />;
    action = (
      <button type="button" className={PRIMARY} onClick={onBack} data-testid="embed-withdraw-done">
        {t("v2.embed.done")}
      </button>
    );
    line = lineEl(t("v2.embed.withdrawDoneLine").replace("{tail}", tail));
    foot = null;
  } else {
    action = (
      <button type="button" className={PRIMARY} onClick={() => setState({ step: "confirm" })} data-testid="embed-withdraw-retry">
        {t("v2.pairPage.fundAgain")}
      </button>
    );
    line = lineEl(t("v2.embed.failed").replace("{reason}", state.reason), "text-p01-red", "embed-withdraw-failed");
  }
  const body = <Block data-testid="embed-withdraw" data-step={state.step} top={<Top>{top}</Top>} action={action} line={line} foot={foot} />;
  // the overlay (the claim page): the same block in a card of a fixed height
  return inline ? body : <div className="card h-56 p-4" data-layout="inline">{body}</div>;
}

/** claimLink: the link the loader found after the partner page's "#", opened sealed here, claimed into this site's balance. */
function LinkClaim({ integrator, secret, tell, onEnded }: { integrator: Integrator; secret: string; tell: Tell; onEnded?: () => void }) {
  const t = useT();
  const cardClass = useCard();
  const inline = useContext(Inline);
  const slots = useContext(InlineSlots);
  const { wallet } = usePayV2();
  const slot = useSlot();
  const [opened, setOpened] = useState<{ kind: "opening" } | { kind: "gone" | "notLink" } | { kind: "link"; text: string } | { kind: "locked"; view: LockedView }>({
    kind: "opening",
  });
  const [state, setState] = useState<{ phase: "idle" | "claiming" | "claimed" } | { phase: "failed"; reason: string }>({ phase: "idle" });
  const [landing, setLanding] = useState(false);
  // framedesign-2026-10-20 (founder): claimed into this site's balance, then on to the user's own wallet when asked
  const [toWallet, setToWallet] = useState(false);
  // the tries by itself stop when the frame goes away
  const alive = useRef(true);
  // one claim at a time, held before the first await: a second click in the same batch still reads this draw's
  // "idle" (verify6 probe P2)
  const claiming = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    const s = readShortLink(secret);
    if (!s) {
      setOpened({ kind: "gone" });
      tell("refused");
      return;
    }
    void openShortLinkHere(s).then((r) => {
      if (!live) return;
      if ("error" in r) {
        setOpened({ kind: "gone" });
        tell("refused");
      } else if (isLockedPayload(r.payload)) {
        // xlock2-2026-10-18: locked to one X account: the X sign-in first, here; nothing new reaches the partner
        const view = readLockedLink(r.payload);
        if (view) setOpened({ kind: "locked", view });
        else {
          setOpened({ kind: "notLink" });
          tell("refused");
        }
      } else if (!readClaimLink(r.payload)) {
        setOpened({ kind: "notLink" });
        tell("refused");
      } else setOpened({ kind: "link", text: r.payload });
    });
    return () => {
      live = false;
    };
  }, [secret, tell]);

  const info = opened.kind === "link" ? readClaimLink(opened.text)! : null;
  const expired = !!info && slot !== null && slot > info.tExp;
  // claimed, not a link that opens, or expired: nothing more to claim here or on styx.cash
  const ended = opened.kind === "gone" || opened.kind === "notLink" || expired || state.phase === "claimed";
  useEffect(() => {
    if (ended) onEnded?.();
  }, [ended, onEnded]);

  if (opened.kind === "opening") return inline ? <InlineBusy amount="" text={t("v2.short.openingTitle")} /> : <Busy text={t("v2.short.openingTitle")} />;
  // the popup opens from this frame's click (styx.cash/x/login); K2 comes back by the popup's message or the worker's
  // pickup (a partitioned frame), then the claim link it opens is claimed here as any
  if (opened.kind === "locked")
    return <LockedLinkClaim view={opened.view} variant="frame" className={cardClass} onUnlocked={(text) => setOpened({ kind: "link", text })} />;
  if (opened.kind !== "link" || !info)
    return inline ? (
      <Block
        top={
          <Top>
            <p className="embed-title">{t("v2.embed.claimFor")}</p>
          </Top>
        }
        action={<DoneButton primary />}
        line={<p className="embed-line text-p01-yellow">{t(opened.kind === "gone" ? "v2.embed.claimGone" : "v2.embed.claimNotLink")}</p>}
      />
    ) : (
      <p className={WARN}>{t(opened.kind === "gone" ? "v2.embed.claimGone" : "v2.embed.claimNotLink")}</p>
    );

  async function claim() {
    if (claiming.current || !wallet?.claim || opened.kind !== "link" || state.phase === "claiming" || state.phase === "claimed") return;
    claiming.current = true;
    let landed = false;
    setState({ phase: "claiming" });
    const started = Date.now();
    try {
      // r9 (devnet 2026-10-17): a link opened within about one epoch of its payment is not found yet ('claim-unlanded');
      // as /app's claim does (ClaimBlock, docs essentials 5a): say it is landing, sync again and try by itself
      for (;;) {
        try {
          await wallet.claim(opened.text);
          break;
        } catch (e) {
          if (!isUnlanded(e)) throw e;
          if (!alive.current) return;
          if (Date.now() - started >= CLAIM_RETRY_FOR_MS) {
            setLanding(false);
            setState({ phase: "failed", reason: t("v2site.claim.landingStill").replace("{minutes}", String(Math.round(CLAIM_RETRY_FOR_MS / 60_000))) });
            return;
          }
          setLanding(true);
          wallet.resync?.();
          await new Promise((r) => setTimeout(r, CLAIM_RETRY_MS));
          if (!alive.current) return;
        }
      }
      landed = true;
      setLanding(false);
      setState({ phase: "claimed" });
      tell("claimed");
    } catch (e) {
      if (!alive.current) return;
      setLanding(false);
      // said here with "Try again"; the partner hears an outcome only when the user ends it (claimed, closed), as for
      // a payment: a "failed" told now would be its final word and a later claim would never reach it
      setState({ phase: "failed", reason: t(errorKey(said(e, "claim"), "generic")) });
    } finally {
      // Try again may start another once this one is over without a claim
      if (!landed) claiming.current = false;
    }
  }

  const back = integrator.returnUrl && (
    <a href={integrator.returnUrl} target="_top" rel="noopener" className="btn-secondary block w-full text-center" data-testid="embed-back">
      {t("v2.embed.back").replace("{name}", integrator.name)}
    </a>
  );
  // the user's own link, opened in the same browser (the claim page's frame opens the balance that made it): said
  const own = !!safe(() => wallet?.claimRefunds?.().some((c) => c.link === opened.text));
  const p = safe(() => wallet?.poolParams() ?? null);
  // what can leave for the wallet once claimed: the link less the claim's fee and the withdrawal's, on the grid
  const toWalletAmount = p ? (() => {
    const left = info.amount - 2n * p.F;
    return left > 0n ? (left / EXIT_GRID_LAMPORTS) * EXIT_GRID_LAMPORTS : 0n;
  })() : 0n;
  if (state.phase === "claimed" && toWallet) return <Withdraw integrator={integrator} preset={toWalletAmount} onBack={() => setToWallet(false)} />;
  // lisavideo r1c (devnet 2026-10-20): a 0.0025 link leaves 0.0012, under the smallest withdrawal: never offered then
  const toWalletButton = (cls: string) =>
    !!wallet?.withdraw && !!p && toWalletAmount >= p.V_exit && (
      <button
        type="button"
        className={cls}
        disabled={state.phase !== "idle" || !wallet?.claim}
        onClick={() => {
          setToWallet(true);
          void claim();
        }}
        data-testid="embed-claim-wallet"
      >
        {t("v2.embed.toMyWallet")}
      </button>
    );
  // framedesign-2026-10-20: inline, the same one block as a payment: the amount, Claim, one line, the way back
  if (inline) {
    const backLink = integrator.returnUrl && (
      <a href={integrator.returnUrl} target="_top" rel="noopener" className="embed-textlink" data-testid="embed-back">
        {t("v2.embed.back").replace("{name}", integrator.name)}
      </a>
    );
    if (state.phase === "claimed")
      return (
        <Block
          data-testid="embed-claimed"
          top={
            <Top>
              <Figure amount={formatSol(info.amount)} sub={<Said text={t("v2.embed.claimedSub")} ok />} />
            </Top>
          }
          action={
            integrator.returnUrl ? (
              <a href={integrator.returnUrl} target="_top" rel="noopener" className={PRIMARY} data-testid="embed-back">
                {t("v2.embed.back").replace("{name}", integrator.name)}
              </a>
            ) : (
              <DoneButton primary />
            )
          }
          line={<p className="embed-line embed-quiet">{t("v2.embed.claimedShort").replace("{name}", integrator.name)}</p>}
        />
      );
    let line = own ? (
      <p className="embed-line embed-quiet" data-testid="embed-claim-own">
        {t("v2.embed.ownLink")}
      </p>
    ) : (
      <p className="embed-line embed-quiet" title={t("v2.embed.claimLine").replace("{name}", integrator.name)}>
        {t("v2.embed.claimShort")}
      </p>
    );
    if (state.phase === "failed")
      line = (
        <p className="embed-line text-p01-red" role="status" title={t("v2.embed.failed").replace("{reason}", state.reason)} data-testid="embed-claim-failed">
          {t("v2.embed.failed").replace("{reason}", state.reason)}
        </p>
      );
    else if (landing)
      line = (
        <p className="embed-line embed-quiet" role="status" data-testid="embed-claim-landing">
          {t("v2site.claim.landing")}
        </p>
      );
    else if (expired) line = <p className="embed-line text-p01-yellow">{t("v2.embed.claimExpired")}</p>;
    return (
      <Block
        data-testid="embed-claim"
        top={
          <Top>
            <Figure amount={formatSol(info.amount)} sub={t("v2.embed.forYou")} />
          </Top>
        }
        action={
          expired ? (
            <DoneButton primary />
          ) : state.phase === "failed" ? (
            <button type="button" className={PRIMARY} onClick={() => void claim()} data-testid="embed-retry">
              {t("v2.pairPage.fundAgain")}
            </button>
          ) : state.phase === "claiming" ? (
            // founder 2026-10-20: the claim into this site balance waits with the ferryman, where the buttons were
            <Skeleton ferry text={t("v2.embed.claiming")} testid="embed-claiming" />
          ) : (
            // a clear choice (founder): kept on this site, or on to the user's own wallet
            <div className="flex gap-2">
              <button type="button" className={`${PRIMARY} min-w-0 flex-1`} disabled={state.phase !== "idle" || !wallet?.claim} onClick={() => void claim()} data-testid="embed-claim-button">
                {t("v2.embed.keepOn").replace("{name}", integrator.name)}
              </button>
              {toWalletButton("btn-secondary flex shrink-0 items-center justify-center")}
            </div>
          )
        }
        line={line}
        foot={
          <>
            <span className="min-w-0 truncate">{slots.claimOnStyx}</span>
            {backLink}
          </>
        }
      />
    );
  }
  if (state.phase === "claimed")
    return (
      <div className={cardClass} data-testid="embed-claimed">
        <p className="text-sm text-p01-text">{t("v2.embed.claimedTitle")}</p>
        <p className="text-xs text-p01-text-muted">{t("v2.embed.claimedBody").replace("{name}", integrator.name)}</p>
        {back}
      </div>
    );
  return (
    <div className={cardClass} data-testid="embed-claim">
      <p className="text-sm text-p01-text">{t("v2.embed.claimTitle").replace("{amount}", formatSol(info.amount))}</p>
      {expired ? (
        <p className={WARN}>{t("v2.embed.claimExpired")}</p>
      ) : (
        <>
          {own ? (
            <p className="text-xs text-p01-text-muted" data-testid="embed-claim-own">
              {t("v2.embed.ownLink")}
            </p>
          ) : (
            <p className="text-xs text-p01-text-muted">{t("v2.embed.claimLine").replace("{name}", integrator.name)}</p>
          )}
          {state.phase === "claiming" ? (
            // founder 2026-10-20: the claim into this site balance waits with the ferryman, where the buttons were
            <p className="flex items-center gap-2 text-sm text-p01-text-muted" role="status" data-testid="embed-claiming">
              <Ferry size="2rem" />
              {t("v2.embed.claiming")}
            </p>
          ) : (
            <>
              <button type="button" className={PRIMARY} disabled={state.phase !== "idle" || !wallet?.claim} onClick={() => void claim()} data-testid="embed-claim-button">
                {t("v2.embed.keepOn").replace("{name}", integrator.name)}
              </button>
              {toWalletButton("btn-secondary w-full")}
            </>
          )}
        </>
      )}
      {landing && (
        <p className="text-xs text-p01-text-muted" data-testid="embed-claim-landing">
          {t("v2site.claim.landing")}
        </p>
      )}
      {state.phase === "failed" && (
        <div className="space-y-2" data-testid="embed-claim-failed">
          <p className="text-sm text-p01-red">{t("v2.embed.failed").replace("{reason}", state.reason)}</p>
          <button type="button" className="btn-secondary w-full" onClick={() => void claim()} data-testid="embed-retry">
            {t("v2.pairPage.fundAgain")}
          </button>
        </div>
      )}
      {back}
    </div>
  );
}
