"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { useConnection } from "@solana/wallet-adapter-react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { WalletProvider } from "@/components/WalletProvider";
import { PRIMARY, WARN } from "@/components/pay/v2/parts";
import UnclaimedLinks from "@/components/pay/v2/UnclaimedLinks";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { checkFreeAmount, formatSol, toLamports } from "@/lib/pay-v2/amount";
import { claimShareUrl, readClaimLink } from "@/lib/pay-v2/claimLink";
import { appPayPath } from "@/lib/pay-v2/payLink";
import { useShortLink } from "@/lib/pay-v2/shortLink";
import { errorKey } from "@/lib/pay-v2/errors";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import type { PreparedPayment } from "@/lib/pay-v2/core";
import { idbStore } from "@/lib/v2/live/idbStore";
import { openShortLinkHere } from "@/lib/net/shortLinkRead";
import { readShortLink } from "@protocol-01/pool-core/short-link";
import { useConfirmGate } from "@/lib/embed/confirmGate";
import { claimPageBase, type Integrator } from "@/lib/embed/integrators";
import { acceptPair, newNonce, pairedMessage, pairUrl } from "@/lib/embed/pairing";
import { acceptRequest, frameIntegrator, parentAllowed, readyMessage, statusMessage, type EmbedRequest, type EmbedStatus } from "@/lib/embed/protocol";

const PayV2Live = dynamic(() => import("@/lib/v2/live/PayV2Live"), { ssr: false });

/** the frame's own random key that seals its balance in the site's partitioned storage (never a protocol secret) */
const LOCAL_KEY = "frame:local-key";
const TERMINAL: readonly EmbedStatus[] = ["sent", "claimed", "cancelled", "refused", "failed"];

export const frameStoreName = (integratorId: string) => `styx-embed-pb-${integratorId}`;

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
 * The SDK v2's frame (app/embed/[integrator], sdkv2-2026-10-17). It serves the integrator its path names, only inside
 * one of that integrator's pages, takes one request from it (a link payment or a claim, lib/embed/protocol.ts), and
 * tells it statuses only. Everything else stays here: this site's private balance (PayV2Live in its frame mode, a
 * balance styx.cash/app made for this site, lib/embed/pairing.ts), the proof, the payment, the link and its sharing.
 */
export default function EmbedFrame({ integratorId }: { integratorId: string }) {
  const t = useT();
  const [integrator] = useState(() => frameIntegrator({ id: integratorId, framed: window.parent !== window }));
  const [request, setRequest] = useState<EmbedRequest | null>(null);
  const [refused, setRefused] = useState(false);
  const partner = useRef<string | null>(null);
  const told = useRef<EmbedStatus | null>(null);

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
    if (!isStyxV2() || !integrator || !parentAllowed(integrator, ancestorOrigins())) {
      setRefused(true);
      return;
    }
    let taken = false;
    const onMessage = (e: MessageEvent) => {
      if (taken) return;
      const r = acceptRequest({ origin: e.origin, source: e.source, data: e.data }, { parent: window.parent, integrator });
      if (!r) return;
      taken = true;
      partner.current = e.origin;
      setRequest(r);
    };
    window.addEventListener("message", onMessage);
    // to each of its origins in turn: only a parent of one of them hears it
    for (const o of integrator.origins) window.parent.postMessage(readyMessage(), o);
    return () => window.removeEventListener("message", onMessage);
  }, [integrator]);

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 p-5" data-testid="embed-frame">
      <header>
        <p className="font-display text-base text-p01-text">Styx</p>
        {integrator && !refused && (
          <p className="mt-1 text-xs text-p01-text-muted" data-testid="embed-partner">
            {t("v2.embed.askedBy").replace("{name}", integrator.name)}
          </p>
        )}
      </header>
      {refused || !integrator ? (
        <div className="card space-y-2 p-4" data-testid="embed-refused">
          <p className="text-sm text-p01-text">{t("v2.embed.refusedTitle")}</p>
          <p className="text-xs text-p01-text-muted">{t("v2.embed.refusedBody")}</p>
        </div>
      ) : !request ? (
        <p className="flex items-center gap-1.5 text-xs text-p01-text-muted" role="status">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {t("v2.embed.waiting")}
        </p>
      ) : (
        <WalletProvider network="devnet">
          <FrameLive integrator={integrator} request={request} tell={tell} />
        </WalletProvider>
      )}
      {integrator && request && <p className="text-xs text-p01-text-dim">{t("v2.embed.partnerSees").replace("{name}", integrator.name)}</p>}
      <p className="text-xs text-p01-text-dim">{t("v2.embed.devnet")}</p>
    </div>
  );
}

function FrameLive({ integrator, request, tell }: { integrator: Integrator; request: EmbedRequest; tell: Tell }) {
  const { connection } = useConnection();
  const storeName = frameStoreName(integrator.id);
  const [localKey, setLocalKey] = useState<Uint8Array | null>(null);
  const [words, setWords] = useState<string[] | null>(null);
  useEffect(() => {
    let live = true;
    void frameLocalKey(storeName).then((k) => live && setLocalKey(k), () => tell("failed"));
    return () => {
      live = false;
    };
  }, [storeName, tell]);
  const frame = useMemo(() => ({ storeName, words }), [storeName, words]);
  if (!localKey) return <Busy text="" />;
  return (
    <PayV2Live meta="" owner={null} connection={connection} signOne={null} localKey={localKey} frame={frame}>
      <FrameBody integrator={integrator} request={request} tell={tell} onWords={setWords} />
    </PayV2Live>
  );
}

function FrameBody({ integrator, request, tell, onWords }: { integrator: Integrator; request: EmbedRequest; tell: Tell; onWords: (w: string[]) => void }) {
  const t = useT();
  const { wallet, privateBalance, opening } = usePayV2();
  const name = integrator.name;
  const slot = useSlot();
  // PayV2Live's frame mode waits (signToOpen set, nothing open) until /app hands this site its balance
  const needsPair = !wallet && !opening && !!privateBalance?.signToOpen;
  const synced = !!wallet && (wallet.syncState?.().everSynced ?? true);

  let body: ReactNode;
  if (needsPair) body = <Pair integrator={integrator} onWords={onWords} />;
  else if (!wallet) body = <Busy text={t("v2.embed.opening").replace("{name}", name)} />;
  else if (!synced) body = <Busy text={t("v2.embed.syncing").replace("{name}", name)} />;
  else if (request.mode === "link") body = <LinkPay integrator={integrator} amount={request.amount} tell={tell} />;
  else body = <LinkClaim integrator={integrator} secret={request.secret} tell={tell} />;

  return (
    <div className="space-y-4">
      {body}
      {/* this site's unclaimed links: copied again or, past their 7 days, taken back here */}
      {wallet && synced && request.mode === "link" && <UnclaimedLinks slot={slot} />}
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

/** No balance for this site yet: styx.cash/app makes it from the user's own (lib/embed/pairing.ts). */
function Pair({ integrator, onWords }: { integrator: Integrator; onWords: (w: string[]) => void }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "waiting" | "blocked">("idle");
  const off = useRef<(() => void) | null>(null);
  useEffect(() => () => off.current?.(), []);
  const start = () => {
    off.current?.();
    const nonce = newNonce();
    const origin = window.location.origin;
    // a tab of styx.cash itself, first party: its opener is this frame, so it can answer this frame and nobody else
    const tab = window.open(pairUrl(origin, integrator.id, nonce), "_blank");
    if (!tab) return setState("blocked");
    setState("waiting");
    const onMessage = (e: MessageEvent) => {
      const words = acceptPair({ origin: e.origin, source: e.source, data: e.data }, { tab, origin, integratorId: integrator.id, nonce });
      if (!words) return;
      off.current?.();
      onWords(words);
      tab.postMessage(pairedMessage(nonce), origin);
    };
    window.addEventListener("message", onMessage);
    off.current = () => window.removeEventListener("message", onMessage);
  };
  return (
    <div className="card space-y-3 p-4" data-testid="embed-pair">
      <p className="text-sm text-p01-text">{t("v2.embed.pairTitle").replace("{name}", integrator.name)}</p>
      <p className="text-xs text-p01-text-muted">{t("v2.embed.pairBody").replace("{name}", integrator.name)}</p>
      <button type="button" className={PRIMARY} onClick={start} data-testid="embed-pair-start">
        {t("v2.embed.pairButton")}
      </button>
      {state === "waiting" && <p className="text-xs text-p01-text-muted">{t("v2.embed.pairWaiting")}</p>}
      {state === "blocked" && <p className={WARN}>{t("v2.embed.pairBlocked")}</p>}
    </div>
  );
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}

/** payLink: a claim link of the partner's amount from this site's balance; the link is shown and shared here only. */
function LinkPay({ integrator, amount, tell }: { integrator: Integrator; amount: string; tell: Tell }) {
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
  const check = checkFreeAmount(amount, { spendable: ready, fee, min: params?.V_min ?? 0n });
  const short = typeof lamports === "bigint" && !check.ok && check.reason === "overBalance" ? lamports + fee - ready : 0n;
  const [prepared, setPrepared] = useState<PreparedPayment | null>(null);
  const [state, setState] = useState<{ phase: "idle" | "sending" } | { phase: "failed"; reason: string } | { phase: "sent"; link: string }>({ phase: "idle" });
  const [funding, setFunding] = useState(false);
  const sentRef = useRef(false);

  // the proof starts as soon as the balance covers it (D-V19 reading (b)): the click only submits
  useEffect(() => {
    if (!wallet || !check.ok || state.phase !== "idle") return;
    let cancelled = false;
    let pp: PreparedPayment | null = null;
    try {
      const plan = wallet.planPayment({ to: { kind: "claim" }, amountLamports: check.lamports, source: "v2-balance" });
      if (plan.route.route !== "v2") throw new Error("route");
      void wallet.prepare(plan).then(
        (p) => {
          if (cancelled) return p.cancel();
          pp = p;
          setPrepared(p);
        },
        (e) => !cancelled && setState({ phase: "failed", reason: t(errorKey(e, "generic")) }),
      );
    } catch (e) {
      setState({ phase: "failed", reason: t(errorKey(e, "generic")) });
    }
    return () => {
      cancelled = true;
      if (pp && !sentRef.current) pp.cancel();
      setPrepared(null);
    };
    // re-planned only when the payment or the balance's readiness changes
  }, [wallet, check.ok, check.ok ? check.lamports : 0n, state.phase === "idle"]);

  async function pay() {
    if (!wallet || !prepared || !gate.accepts() || state.phase !== "idle") return;
    setState({ phase: "sending" });
    try {
      const r = await wallet.send(prepared, { mode: "immediate" });
      sentRef.current = true;
      if (!r.claimLink) throw new Error("no link");
      setState({ phase: "sent", link: r.claimLink });
      tell("sent");
    } catch (e) {
      setState({ phase: "failed", reason: t(errorKey(e, "sendGeneric")) });
      tell("failed");
    }
  }

  const fund = async () => {
    if (!wallet || short <= 0n) return;
    const min = params?.V_min ?? 0n;
    const r = await wallet.createRequest({ amountLamports: short > min ? short : min });
    // the request travels in the fragment of a styx.cash tab, first party; this frame keeps nothing of the payer
    window.open(`${window.location.origin}${appPayPath({ kind: "request", text: r.text })}`, "_blank", "noopener");
    setFunding(true);
  };

  if (state.phase === "sent") return <LinkShare integrator={integrator} link={state.link} amount={amount} />;
  const shown = typeof lamports === "bigint" ? formatSol(lamports) : amount;
  return (
    <div ref={card} className="card space-y-3 p-4" data-testid="embed-link">
      <p className="text-sm text-p01-text">{t("v2.embed.linkTitle").replace("{amount}", shown)}</p>
      <p className="text-xs text-p01-text-muted" data-testid="embed-balance">
        {t("v2.embed.balance").replace("{name}", integrator.name).replace("{amount}", formatSol(ready))}
      </p>
      {maturing > 0n && <p className="text-xs text-p01-text-muted">{t("v2.embed.maturing").replace("{amount}", formatSol(maturing))}</p>}
      <p className={WARN}>{t("v2.embed.linkLine")}</p>
      <p className="text-xs text-p01-text-dim">{t("v2.embed.fee").replace("{fee}", formatSol(fee))}</p>
      {short > 0n && maturing < short && (
        <div className="space-y-2" data-testid="embed-fund">
          <p className="text-xs text-p01-text-muted">{t("v2.embed.fundLine").replace("{amount}", formatSol(short))}</p>
          <button type="button" className="btn-secondary w-full" onClick={() => void fund()} data-testid="embed-fund-start">
            {t("v2.embed.fundButton")}
          </button>
          {funding && <p className="text-xs text-p01-text-muted">{t("v2.embed.fundWaiting")}</p>}
        </div>
      )}
      {check.ok && !prepared && state.phase === "idle" && <Busy text={t("v2.embed.proving")} />}
      {state.phase === "failed" && <p className="text-sm text-p01-red">{t("v2.embed.failed").replace("{reason}", state.reason)}</p>}
      <button
        type="button"
        className={PRIMARY}
        disabled={!prepared || !gate.armed || state.phase !== "idle"}
        onPointerDown={gate.press}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && gate.press()}
        onClick={() => void pay()}
        data-testid="embed-confirm"
      >
        {state.phase === "sending" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {state.phase === "sending" ? t("v2.embed.sending") : t("v2.embed.confirm").replace("{amount}", shown)}
      </button>
      {!gate.armed && <p className="text-xs text-p01-text-dim">{t("v2.embed.gate")}</p>}
      {state.phase !== "sending" && (
        <button type="button" className="btn-secondary w-full" onClick={() => tell("cancelled")} data-testid="embed-cancel">
          {t("v2.embed.cancel")}
        </button>
      )}
    </div>
  );
}

/**
 * The link, inside the frame only: its short form on this integrator's own claim page when it has one (the same
 * secret; <origin>/r#<s>), else on styx.cash; the full styx.cash link when no short link could be made.
 */
function LinkShare({ integrator, link, amount }: { integrator: Integrator; link: string; amount: string }) {
  const t = useT();
  const short = useShortLink("claim", link);
  const [copied, setCopied] = useState(false);
  const origin = window.location.origin;
  const secret = short ? short.slice(short.indexOf("#") + 1) : null;
  const url = secret ? `${claimPageBase(integrator, origin)}#${secret}` : claimShareUrl(link, origin);
  return (
    <div className="card space-y-3 p-4" data-testid="embed-sent">
      <p className="text-sm text-p01-text">{t("v2.embed.sentTitle")}</p>
      <p className="text-xs text-p01-text-muted">{t("v2.embed.sentBody").replace("{name}", integrator.name)}</p>
      <p className="break-all font-mono text-xs text-p01-text" data-testid="embed-link-url" data-amount={amount}>
        {url}
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true))} data-testid="embed-copy">
          {copied ? t("v2.embed.copied") : t("v2.embed.copy")}
        </button>
        {typeof navigator.share === "function" && (
          <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => void navigator.share({ url }).catch(() => undefined)}>
            {t("v2.embed.share")}
          </button>
        )}
      </div>
      <p className={WARN}>{t("v2.embed.linkLine")}</p>
    </div>
  );
}

/** claimLink: the link the loader found after the partner page's "#", opened sealed here, claimed into this site's balance. */
function LinkClaim({ integrator, secret, tell }: { integrator: Integrator; secret: string; tell: Tell }) {
  const t = useT();
  const { wallet } = usePayV2();
  const slot = useSlot();
  const [opened, setOpened] = useState<{ kind: "opening" } | { kind: "gone" | "notLink" } | { kind: "link"; text: string }>({ kind: "opening" });
  const [state, setState] = useState<{ phase: "idle" | "claiming" | "claimed" } | { phase: "failed"; reason: string }>({ phase: "idle" });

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
      } else if (!readClaimLink(r.payload)) {
        setOpened({ kind: "notLink" });
        tell("refused");
      } else setOpened({ kind: "link", text: r.payload });
    });
    return () => {
      live = false;
    };
  }, [secret, tell]);

  if (opened.kind === "opening") return <Busy text={t("v2.short.openingTitle")} />;
  if (opened.kind !== "link") return <p className={WARN}>{t(opened.kind === "gone" ? "v2.embed.claimGone" : "v2.embed.claimNotLink")}</p>;
  const info = readClaimLink(opened.text)!;
  const expired = slot !== null && slot > info.tExp;

  async function claim() {
    if (!wallet?.claim || opened.kind !== "link" || state.phase !== "idle") return;
    setState({ phase: "claiming" });
    try {
      await wallet.claim(opened.text);
      setState({ phase: "claimed" });
      tell("claimed");
    } catch (e) {
      setState({ phase: "failed", reason: t(errorKey(e, "generic")) });
      tell("failed");
    }
  }

  const back = integrator.returnUrl && (
    <a href={integrator.returnUrl} target="_top" rel="noopener" className="btn-secondary block w-full text-center" data-testid="embed-back">
      {t("v2.embed.back").replace("{name}", integrator.name)}
    </a>
  );
  if (state.phase === "claimed")
    return (
      <div className="card space-y-3 p-4" data-testid="embed-claimed">
        <p className="text-sm text-p01-text">{t("v2.embed.claimedTitle")}</p>
        <p className="text-xs text-p01-text-muted">{t("v2.embed.claimedBody").replace("{name}", integrator.name)}</p>
        {back}
      </div>
    );
  return (
    <div className="card space-y-3 p-4" data-testid="embed-claim">
      <p className="text-sm text-p01-text">{t("v2.embed.claimTitle").replace("{amount}", formatSol(info.amount))}</p>
      {expired ? (
        <p className={WARN}>{t("v2.embed.claimExpired")}</p>
      ) : (
        <>
          <p className="text-xs text-p01-text-muted">{t("v2.embed.claimLine").replace("{name}", integrator.name)}</p>
          <button type="button" className={PRIMARY} disabled={state.phase !== "idle" || !wallet?.claim} onClick={() => void claim()} data-testid="embed-claim-button">
            {state.phase === "claiming" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {state.phase === "claiming" ? t("v2.embed.claiming") : t("v2.embed.claimButton")}
          </button>
        </>
      )}
      {state.phase === "failed" && <p className="text-sm text-p01-red">{t("v2.embed.failed").replace("{reason}", state.reason)}</p>}
      {back}
    </div>
  );
}
