"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Connection, PublicKey, Transaction } from "@solana/web3.js";
import clsx from "clsx";
import { trialMark } from "@/envelope-runtime/lib/v2/trialClock";
import QRCode from "react-qr-code";
import { Copy } from "lucide-react";
import { useT } from "@/i18n/index";
import { usePayV2 } from "@/envelope-runtime/lib/pay-v2/wire";
import { readIntentFragment } from "@/lib/embed/intent";
import { formatSol } from "@/envelope-runtime/lib/pay-v2/amount";
import type { PoolToken } from "@/lib/privacy/pool/denominatedPool";
import PoolPanel from "@/components/pay/PoolPanel";
import SubscriptionsPanel from "@/components/pay/SubscriptionsPanel";
import FreeAmountSend from "@/envelope-runtime/components/pay/v2/FreeAmountSend";
import FreeAmountTopUp from "@/envelope-runtime/components/pay/v2/FreeAmountTopUp";
import RequestBlock from "@/envelope-runtime/components/pay/v2/RequestBlock";
import SubscriptionsV2Pane, { useSubscriptionsV2 } from "@/components/pay/v2/SubscriptionsV2Pane";
import ClaimBlock from "@/envelope-runtime/components/pay/v2/ClaimBlock";
import UnclaimedLinks from "@/envelope-runtime/components/pay/v2/UnclaimedLinks";
import { claimLinkFromHash } from "@/envelope-runtime/lib/pay-v2/claimLink";
import { payShareUrl, readPayFragment } from "@/envelope-runtime/lib/pay-v2/payLink";
import { copyWhenReady, useShortLink } from "@/envelope-runtime/lib/pay-v2/shortLink";
import { formatElapsed, formatWait, setupState } from "@/envelope-runtime/components/pay/v2/parts";
import SetupDialog from "@/envelope-runtime/components/pay/v2/SetupDialog";
import { FreshBackupButton } from "@/envelope-runtime/components/pay/v2/FreshBackup";
import BackupReminder from "@/envelope-runtime/components/pay/v2/BackupReminder";
import RestoreDialog from "@/envelope-runtime/components/pay/v2/RestoreDialog";
import PartnerBalances from "@/envelope-runtime/components/pay/v2/PartnerBalances";
import BringInBalance from "@/envelope-runtime/components/pay/v2/BringInBalance";
import { PendingDeposits } from "@/envelope-runtime/components/pay/v2/OneTimeFunding";

/**
 * The envelope trial opens on a public top-up for a connected wallet, or on Receive for a words-only wallet.
 * Outside the trial, Send can schedule funding for a payment. The old-note tools
 * sit in one collapsed Advanced section, one line each (PoolPanel `tools`), mounted only once it is opened so their
 * scans never run on a plain visit. Subscriptions shows the v2 flow when the integration provides it, and the
 * existing subscriptions of the older pools otherwise (v2 subscriptions stay behind their own switch). A link payment
 * is claimed from Receive (ClaimBlock, also opened by /app#claim=...); the payer takes back an unclaimed one under
 * Advanced once it has expired (UnclaimedLinks). Founder 2026-10-15: the old v1 notes are looked for only when the user
 * asks, with "Look for my old v1 funds" at the top of Advanced (OldV1Funds); nothing scans the v1 pools at open.
 */

type V2Tab = "topup" | "send" | "receive" | "subs";
// Point 95 (founder 2026-10-07): subscriptions are parked for deeper work; v2 is send and receive. The tab and its
// code stay for the day they come back (set SUBS_PARKED to false).
const SUBS_PARKED = true;
const TABS: { id: V2Tab; key: string }[] = [
  { id: "topup", key: "v2.app.tabTopUp" },
  { id: "send", key: "v2.app.tabSend" },
  { id: "receive", key: "v2.app.tabReceive" },
  ...(SUBS_PARKED ? [] : [{ id: "subs" as const, key: "v2.app.tabSubs" }]),
];

export default function AppV2(props: {
  /**
   * the v1 identity (its meta) for the older pools' tools; privacy-2026-11 fix 11 (plan review P7): null until the user
   * asks for the older pools, the private balance opens without it
   */
  meta: string | null;
  /** asks the v1 identity (the older pools' signature) and returns its meta */
  v1Identity?: (() => Promise<string | null>) | null;
  /** the connected wallet; null in words mode (wallet-2026-11-04): no older pools' tools, no subscriptions */
  owner: PublicKey | null;
  connection: Connection;
  signOne: ((tx: Transaction) => Promise<Transaction>) | null;
  token: PoolToken;
  /** The connected wallet's button (disconnect), drawn at the end of the tab bar as in the classic app. */
  walletButton: ReactNode;
  onSendBusy?: (busy: boolean) => void;
  onToolsBusy?: (busy: boolean) => void;
}) {
  const t = useT();
  // A link opened as /app#claim=styx-claim:... lands on Receive with the link in the claim spot; the fragment is then
  // dropped from the address bar so the link does not stay in the page's history entry.
  const [openedLink] = useState(() => (typeof window === "undefined" ? null : claimLinkFromHash(window.location.hash)));
  const [openedInbox] = useState(() => typeof window !== "undefined" && window.location.hash === "#received");
  // A /pay link's "Connect wallet to pay" (founder 2026-10-07) opens /app#request=... or /app#address=...: Send opens
  // with the recipient filled in, and the amount too when the request names one; the fragment is dropped the same way.
  const [openedPay] = useState(() => (typeof window === "undefined" ? null : readPayFragment(window.location.hash)));
  // an SDK frame's payment opened here (lib/embed/intent.ts): Send opens with it, the user confirms
  const [openedIntent] = useState(() => (typeof window === "undefined" ? null : readIntentFragment(window.location.hash)));
  useEffect(() => {
    if (openedLink || openedPay || openedIntent || openedInbox) window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }, [openedLink, openedPay, openedIntent, openedInbox]);
  const envelopeTrial = true;
  const showTopUp = envelopeTrial && !!props.owner;
  const firstTab = openedLink || openedInbox ? "receive" : openedPay || openedIntent ? "send"
    : showTopUp ? "topup" : envelopeTrial ? "receive" : "send";
  const [tab, setTab] = useState<V2Tab>(firstTab);
  const [visited, setVisited] = useState<ReadonlySet<V2Tab>>(() => new Set<V2Tab>([firstTab]));
  const slot = useSlot(props.connection);
  const [sendBusy, setSendBusy] = useState(false);
  const [topUpBusy, setTopUpBusy] = useState(false);
  const [toolsOpened, setToolsOpened] = useState(false);
  useEffect(() => setVisited((prev) => (prev.has(tab) ? prev : new Set([...prev, tab]))), [tab]);
  const { onSendBusy } = props;
  useEffect(() => onSendBusy?.(sendBusy || topUpBusy), [sendBusy, topUpBusy, onSendBusy]);
  const show = (id: V2Tab) => (tab === id ? undefined : "hidden");
  // Receive says once, at its top, what this build has not connected (not inside each card).
  const { wallet, opening, privateBalance, relayReady } = usePayV2();
  const waitingForWallet = !wallet && (opening || !!privateBalance?.signToOpen);
  const receiveOff = !wallet ? (opening ? null : t("v2.app.receiveOff")) : !wallet.claim ? t("v2.claim.notConnected") : null;

  return (
    <div className="styx-app-ready" data-variant="v2">
      <PrivateBalance envelopeTrial={envelopeTrial} />
      <BackupReminder />
      <PendingDeposits />
      {wallet && !relayReady && <p className="styx-tool-note mb-3" role="status">{t("v2site.envelopes.offline")}</p>}
      <div className="styx-app-toolbar">
        <div className="styx-app-tabs">
          {TABS.filter(({ id }) => id !== "topup" || showTopUp).map(({ id, key }) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className="styx-app-tab"
              data-active={tab === id ? "true" : undefined}
              aria-current={tab === id ? "true" : undefined}
            >
              {t(key)}
              {((id === "send" && sendBusy) || (id === "topup" && topUpBusy)) && <span className="styx-app-busy" role="img" aria-label={t("pay.tabs.busyLabel")} />}
            </button>
          ))}
        </div>
        <CopyAddressButton />
        {props.walletButton}
      </div>

      {showTopUp && visited.has("topup") && (
        <div className={clsx("styx-app-pane", show("topup"))}>
          <FreeAmountTopUp onBusyChange={setTopUpBusy} onSend={() => setTab("send")} />
        </div>
      )}
      {visited.has("send") && !waitingForWallet && (
        <div className={clsx("styx-app-pane", show("send"))}>
          <FreeAmountSend
            onBusyChange={setSendBusy}
            onTopUp={showTopUp ? () => setTab("topup") : undefined}
            initialTo={openedPay?.text ?? (openedIntent?.mode === "send" ? openedIntent.to : undefined)}
            initialAmount={openedPay && openedPay.amount > 0n ? formatSol(openedPay.amount) : openedIntent?.amount}
            initialAsLink={openedIntent?.mode === "link"}
          />
        </div>
      )}
      {visited.has("receive") && !waitingForWallet && (
        <div className={clsx("styx-app-pane space-y-4", show("receive"))}>
          {receiveOff && (
            <p className="text-xs text-p01-text-muted" data-testid="v2-receive-off">
              {receiveOff}
            </p>
          )}
          <StyxAddress />
          {/* Two cards, side by side from 768px: ask for a payment, claim a link. */}
          <div className="styx-receive-grid">
            <RequestBlock inlineNotice={false} />
            <ClaimBlock key={props.owner?.toBase58() ?? "words"} slot={slot} initialLink={openedLink}
              v1Identity={props.v1Identity} inlineNotice={false} />
          </div>
        </div>
      )}
      {visited.has("subs") && props.owner && (
        <div className={clsx("styx-app-pane", show("subs"))}>
          {props.meta ? (
            <SubscriptionsTab meta={props.meta} owner={props.owner} connection={props.connection} />
          ) : (
            <OlderPoolsSign v1Identity={props.v1Identity ?? null} />
          )}
        </div>
      )}

      {SUBS_PARKED && !envelopeTrial && (
        <p className="mt-4 text-xs text-p01-text-muted" data-testid="v2-subs-parked">
          {t("v2.app.subsParked")}
        </p>
      )}

      <details
        className="styx-adv"
        data-testid="v2-advanced"
        onToggle={(e) => {
          if ((e.currentTarget as HTMLDetailsElement).open) setToolsOpened(true);
        }}
      >
        <summary>{t("v2.app.advanced")}</summary>
        {toolsOpened && (
          <div className="pb-2">
            <OldV1Funds needsSignature={!props.meta} />
            {/* this balance never locks a link (the X lock is the SDK frame's): a restored free link is copied again */}
            <UnclaimedLinks slot={slot} neverLocked />
            {!envelopeTrial && <>
              <PartnerBalances />
              <BringInBalance />
            </>}
            {/* privacy-2026-11 fix 11: the older pools' tools read with the v1 identity, asked here when it is not given;
                words mode (no wallet, owner null): no older pools' tools */}
            {props.owner &&
              (props.meta ? (
                <PoolPanel
                  tools
                  token={props.token}
                  meta={props.meta}
                  owner={props.owner}
                  connection={props.connection}
                  signOne={props.signOne}
                  onBusyChange={props.onToolsBusy}
                />
              ) : (
                <OlderPoolsSign v1Identity={props.v1Identity ?? null} />
              ))}
          </div>
        )}
      </details>
    </div>
  );
}

/**
 * "Look for my old v1 funds" (founder 2026-10-15): the v1 pool scan, on the user's request only, the same for every
 * wallet. The notes it finds join the private balance and pay through migrate_v1, as they did when the page scanned
 * at every open.
 */
function OldV1Funds(props: { needsSignature: boolean }) {
  const t = useT();
  const { v1Funds } = usePayV2();
  const [state, setState] = useState<{ phase: "idle" | "working" | "failed" | "refused" } | { phase: "done"; count: number; lamports: bigint }>({ phase: "idle" });
  if (!v1Funds) return null;
  const find = async () => {
    setState({ phase: "working" });
    try {
      setState({ phase: "done", ...(await v1Funds.find()) });
    } catch (e) {
      // privacy-2026-11 fix 11: the older pools' signature was not given, so nothing was read
      setState({ phase: (e as { code?: string })?.code === "v1-identity" ? "refused" : "failed" });
    }
  };
  return (
    <div className="styx-tool-row" data-testid="v2-old-v1">
      <div className="min-w-0">
        <p className="styx-tool-title">{t("v2.advanced.oldV1Title")}</p>
        <p className="styx-tool-note">{t("v2.advanced.oldV1Note")}</p>
        {props.needsSignature && state.phase !== "done" && (
          <p className="styx-tool-note" data-testid="v2-old-v1-sign">
            {t("v2.advanced.oldV1Sign")}
          </p>
        )}
        {state.phase === "done" && (
          <p className="styx-tool-note text-p01-cyan" data-testid="v2-old-v1-result" aria-live="polite">
            {state.count > 0
              ? t("v2.advanced.oldV1Found").replace("{count}", String(state.count)).replace("{amount}", formatSol(state.lamports))
              : t("v2.advanced.oldV1None")}
          </p>
        )}
        {state.phase === "failed" && <p className="styx-tool-note text-p01-red">{t("v2.advanced.oldV1Failed")}</p>}
        {state.phase === "refused" && (
          <p className="styx-tool-note text-p01-red" data-testid="v2-old-v1-refused">
            {t("v2.advanced.oldV1Refused")}
          </p>
        )}
      </div>
      <button type="button" className="styx-tool-btn" onClick={() => void find()} disabled={state.phase === "working"}>
        {state.phase === "working" ? t("v2.advanced.working") : t("v2.advanced.oldV1Find")}
      </button>
    </div>
  );
}

/**
 * privacy-2026-11 fix 11 (plan review P7): the older pools' tools (and their subscriptions) need the v1 identity, which
 * the private balance no longer asks. One row says so and asks its signature; once given, the tools mount.
 */
function OlderPoolsSign(props: { v1Identity: (() => Promise<string | null>) | null }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "working" | "refused">("idle");
  if (!props.v1Identity) return null;
  const ask = props.v1Identity;
  const sign = async () => {
    setState("working");
    try {
      setState((await ask()) ? "idle" : "refused");
    } catch {
      setState("refused");
    }
  };
  return (
    <div className="styx-tool-row" data-testid="v2-older-pools-sign">
      <div className="min-w-0">
        <p className="styx-tool-title">{t("v2.advanced.oldToolsTitle")}</p>
        <p className="styx-tool-note">{t("v2.advanced.oldToolsNote")}</p>
        {state === "refused" && <p className="styx-tool-note text-p01-red">{t("v2.advanced.oldToolsRefused")}</p>}
      </div>
      <button type="button" className="styx-tool-btn" onClick={() => void sign()} disabled={state === "working"}>
        {state === "working" ? t("pay.derive.waiting") : t("v2.advanced.oldToolsSign")}
      </button>
    </div>
  );
}

/** The chain's current slot, read every 30 s while /app is open: what a link's expiry is measured against. */
function useSlot(connection: Connection): bigint | null {
  const [slot, setSlot] = useState<bigint | null>(null);
  useEffect(() => {
    if (typeof connection.getSlot !== "function") return;
    let live = true;
    const read = () =>
      connection
        .getSlot()
        .then((s) => live && setSlot(BigInt(s)))
        .catch(() => undefined);
    void read();
    const timer = setInterval(read, 30_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [connection]);
  return slot;
}

/**
 * The private balance, one line, and what is still maturing on a second. Before the create or unlock dialog has run
 * on this device the core has no balance to read: the card says so and opens that dialog (hotfix 2026-10-07); "Not
 * connected in this build" stays for a build with no core wired. Once open, the first sync runs in the background:
 * until it ends the card shows its progress instead of an amount, and a stopped sync says why, with Try again.
 * Plug and play (founder 2026-10-07 point 78): "Restore my private balance" from the 24 words, offered while a
 * restore would replace nothing, and the only way in when this browser keeps a balance the signature cannot open.
 */
function PrivateBalance({ envelopeTrial }: { envelopeTrial: boolean }) {
  const t = useT();
  const { wallet, setup, privateBalance, opening, retryEnvelopePool, mirrorUnavailable } = usePayV2();
  const [tick, setTick] = useState(0);
  const [, setSyncTick] = useState(0);
  const [setupOpen, setSetupOpen] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [restored, setRestored] = useState(false);
  // progress events redraw the sync line only; every other event can change the balance
  useEffect(
    () => wallet?.on((e) => (e.kind === "syncProgress" ? setSyncTick((n) => n + 1) : setTick((n) => n + 1))),
    [wallet],
  );
  const state = setupState(setup);
  const sync = (() => {
    try {
      return wallet?.syncState?.() ?? null;
    } catch {
      return null;
    }
  })();
  // the time so far moves once a second while a sync runs
  useEffect(() => {
    if (mirrorUnavailable || sync?.phase !== "syncing") return;
    const timer = setInterval(() => setSyncTick((n) => n + 1), 1_000);
    return () => clearInterval(timer);
  }, [sync?.phase, mirrorUnavailable]);
  const balance = useMemo(() => {
    try {
      return wallet?.balance() ?? null;
    } catch {
      return null;
    }
  }, [wallet, tick, state]);
  const ready = balance ? balance.v2.ready + (envelopeTrial ? 0n : balance.v1.lamports) : null;
  const privateReady = balance?.v2.ready;
  const privateTotal = balance?.v2.lamports;
  useEffect(() => {
    if (privateReady !== undefined && privateTotal !== undefined) trialMark("balance.rendered", privateReady.toString() + "/" + privateTotal.toString());
  }, [privateReady, privateTotal]);
  const maturing = balance ? balance.v2.maturing.reduce((s, n) => s + n.v, 0n) : 0n;
  const readyReserve = envelopeTrial ? balance?.v2.readyFeeReserve ?? 0n : 0n;
  const maturingReserve = envelopeTrial && balance ? balance.v2.maturing.reduce((sum, n) => sum + (n.feeReserve ?? 0n), 0n) : 0n;
  const wait = balance && balance.v2.maturing.length ? Math.max(...balance.v2.maturing.map((n) => n.secondsLeft)) : 0;
  // the earliest every maturing note could be ready, when the wallet shows a range (fix/maturity-display 2026-10-15)
  const waitMin = balance && balance.v2.maturing.some((n) => n.secondsLeftMin !== undefined) ? Math.max(...balance.v2.maturing.map((n) => n.secondsLeftMin ?? n.secondsLeft)) : undefined;
  const elapsed = formatElapsed(Date.now() - (sync?.startedAt ?? Date.now()));
  // a wallet with a backup medium (made with the setup dialog): what is not in a checked backup yet
  const hasMedium = (() => {
    try {
      return !!setup?.backupMedium?.();
    } catch {
      return false;
    }
  })();
  const unbacked = hasMedium && balance ? balance.backup.unbackedLamports : 0n;
  const syncLine =
    sync && sync.phase !== "failed" && sync.phase !== "synced"
      ? sync.total
        ? t("v2.app.syncing").replace("{pct}", String(Math.floor((sync.done * 100) / sync.total))).replace("{elapsed}", elapsed)
        : t("v2.app.syncingStart").replace("{elapsed}", elapsed)
      : null;
  const syncFailed = sync?.phase === "failed" && (
    <div className="mt-1 flex flex-wrap items-center gap-3" data-testid="v2-sync-failed">
      <p className="text-xs text-p01-yellow">{t(sync.error === "check" ? "v2.app.syncFailedCheck" : "v2.app.syncFailedNetwork")}</p>
      <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => wallet?.resync?.()}>
        {t("v2.app.syncRetry")}
      </button>
    </div>
  );
  const canRestore = (() => {
    try {
      return !!privateBalance && (privateBalance.cannotOpen || privateBalance.canRestore());
    } catch {
      return false;
    }
  })();
  const restoreLink = canRestore && (
    <button type="button" className="mt-2 text-xs text-p01-text-muted underline underline-offset-2 hover:text-p01-cyan" onClick={() => setRestoreOpen(true)}>
      {t("v2.restore.link")}
    </button>
  );
  return (
    <div className="card mb-4 p-4" data-testid="v2-balance">
      <p className="text-xs uppercase tracking-wider text-p01-text-muted">{t("v2.app.balanceLabel")}</p>
      {retryEnvelopePool ? (
        <div className="mt-1">
          <p role="alert" className="text-sm">{t("v2.app.envelopePoolBlocked")}</p>
          <button type="button" className="btn-secondary mt-2" onClick={retryEnvelopePool}>{t("v2.send.strictRecheck")}</button>
        </div>
      ) : privateBalance?.signToOpen ? (
        // decision 80: no setup step; the private balance waits only for its own signature
        privateBalance.signing ? (
          <p className="mt-1 text-sm text-p01-text-muted">{t("v2.app.signingNow")}</p>
        ) : (
          <div className="mt-1 flex flex-wrap items-center gap-3" data-testid="v2-sign-to-open">
            <p className="text-sm text-p01-text-muted">{t("v2.app.signToOpen")}</p>
            <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => void privateBalance.signToOpen?.()}>
              {t("v2.app.signToOpenButton")}
            </button>
          </div>
        )
      ) : privateBalance?.cannotOpen ? (
        <p className="mt-1 text-sm text-p01-text-muted">{t("v2.app.cannotOpen")}</p>
      ) : ready === null && (state === "none" || state === "locked") ? (
        <div className="mt-1 flex flex-wrap items-center gap-3" data-testid="v2-balance-setup">
          <p className="text-sm text-p01-text-muted">{t(state === "locked" ? "v2.app.balanceLocked" : "v2.app.balanceNone")}</p>
          <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => setSetupOpen(true)}>
            {t(state === "locked" ? "v2.app.balanceUnlock" : "v2.app.balanceSetup")}
          </button>
        </div>
      ) : ready === null ? (
        // while the integration opens it: a neutral line, never "not connected" (founder 2026-10-07)
        <p className="mt-1 text-sm text-p01-text-muted">{t(opening && !wallet ? "v2.app.opening" : "v2.app.balanceOff")}</p>
      ) : mirrorUnavailable && !sync?.everSynced ? (
        <p className="mt-1 text-sm text-p01-text-muted" role="status">{t("v2site.envelopes.balanceUnavailable")}</p>
      ) : sync && !sync.everSynced ? (
        // the balance is not known before the first sync ends: its progress, or why it stopped
        syncLine ? (
          <p className="mt-1 text-sm text-p01-text-muted" data-testid="v2-syncing" aria-live="polite">
            {syncLine}
          </p>
        ) : (
          syncFailed
        )
      ) : (
        <>
          <p className="mt-1 font-mono text-2xl text-p01-text">{formatSol(ready - readyReserve)} SOL</p>
          {mirrorUnavailable && <p className="mt-1 text-xs text-p01-text-muted" role="status">{t("v2site.envelopes.lastKnownBalance")}</p>}
          {readyReserve > 0n && <p className="mt-1 text-xs text-p01-text-muted">{t("v2.app.firstSendReserve").replace("{reserve}", formatSol(readyReserve))}</p>}
          {envelopeTrial && balance && balance.v1.lamports > 0n && (
            <p className="mt-1 text-xs text-p01-text-muted">
              {t("v2.app.olderBalance").replace("{amount}", formatSol(balance.v1.lamports))}
            </p>
          )}
          {maturing > 0n && (
            <p className="mt-1 text-xs text-p01-text-dim">
              {t("v2.app.balanceMaturing").replace("{amount}", formatSol(maturing - maturingReserve)).replace("{wait}", formatWait(wait, waitMin))}
              {maturingReserve > 0n && <> {t("v2.app.pendingReserve").replace("{reserve}", formatSol(maturingReserve))}</>}
            </p>
          )}
          {unbacked > 0n && (
            // phase 1c: value that landed but is not in a checked backup yet is said at once, with the fresh backup
            <div className="mt-2 flex flex-wrap items-center gap-3" data-testid="v2-unbacked">
              <p className="text-xs text-p01-yellow">{t("v2.fresh.unbacked").replace("{amount}", formatSol(unbacked))}</p>
              <FreshBackupButton onDone={() => setTick((n) => n + 1)} />
            </div>
          )}
          {!mirrorUnavailable && syncFailed}
        </>
      )}
      {restored && <p className="mt-1 text-xs text-p01-cyan">{t("v2.restore.done")}</p>}
      {restoreLink}
      {setupOpen && setup && <SetupDialog setup={setup} onClose={() => setSetupOpen(false)} />}
      {restoreOpen && privateBalance && (
        <RestoreDialog pb={privateBalance} onClose={() => setRestoreOpen(false)} onDone={() => (setRestoreOpen(false), setRestored(true))} />
      )}
    </div>
  );
}

/**
 * The static Styx address, when the core has one (wp9core: not built yet). The QR and Copy are its clickable link
 * (founder 2026-10-07 16:10: https://<site>/pay#address=..., the address after the "#"), which opens Styx for whoever
 * has it; the raw address stays folded with its own copy, for a Styx app that takes it as text.
 */
function StyxAddress() {
  const t = useT();
  const { wallet } = usePayV2();
  const [copied, setCopied] = useState(false);
  const [rawCopied, setRawCopied] = useState(false);
  const [fullCopied, setFullCopied] = useState(false);
  let address: string | null = null;
  try {
    address = wallet?.address?.() ?? null;
  } catch {
    address = null;
  }
  // founder 2026-10-16: the short link first once the core made it (https://<site>/r#...), the full one kept beside it.
  // verify3 F19: drawn, the card only shows a live short link (no `make`: this hook also runs on mount, on every new
  // view and with the pane hidden); its Copy click is what may put it, a new one when the old may be gone, and the QR
  // shows it from then on (until the next view, which reads it back as live)
  const live = useShortLink("address", address);
  const [minted, setMinted] = useState<{ view: unknown; url: string } | null>(null);
  const short = (minted && minted.view === wallet ? minted.url : null) ?? live;
  if (!address) return null;
  const full = payShareUrl("address", address, window.location.origin);
  const url = short ?? full;
  function copy() {
    const view = wallet;
    void copyWhenReady(
      (async () => {
        const made = view?.shortLink ? await view.shortLink("address", address!, { make: true }).catch(() => null) : null;
        if (made) setMinted({ view, url: made });
        return made ?? url;
      })(),
    ).then(() => setCopied(true));
  }
  return (
    <div className="card space-y-2 p-4">
      <p className="text-xs uppercase tracking-wider text-p01-text-muted">{t("v2.app.addressLabel")}</p>
      {/* 1,671 characters: copied and scanned, never typed; shown short, the full text folded (a shorter page) */}
      <div className="flex flex-col items-start gap-3 sm:flex-row">
        <div className="shrink-0 bg-white p-2" data-testid="v2-address-qr">
          <QRCode value={url} size={160} level="L" />
        </div>
        <div className="w-full min-w-0 space-y-1">
          <p className="font-mono text-xs text-p01-text" data-testid="v2-address-short">
            {address.length > 24 ? `${address.slice(0, 10)}...${address.slice(-8)}` : address}
          </p>
          <p className="text-xs text-p01-text-muted">{t("v2.app.addressLinkNote")}</p>
          {address.length > 24 && (
            <details className="text-xs text-p01-text-dim" data-testid="v2-address-full">
              <summary className="cursor-pointer">{t("v2.app.showAddress")}</summary>
              <p className="mt-1 break-all font-mono text-p01-text">{address}</p>
              <button
                type="button"
                className="btn-secondary mt-1 px-3 py-1 text-xs"
                onClick={() => void navigator.clipboard?.writeText(address!).then(() => setRawCopied(true))}
              >
                {rawCopied ? t("v2.app.copied") : t("v2.request.rawCopy")}
              </button>
            </details>
          )}
        </div>
      </div>
      <button
        type="button"
        className="btn-secondary px-3 py-1 text-xs"
        onClick={copy}
        data-testid="v2-address-copy"
      >
        {copied ? t("v2.app.copied") : t("v2.app.copy")}
      </button>
      {short && (
        <>
          <button
            type="button"
            className="btn-secondary ml-2 px-3 py-1 text-xs"
            onClick={() => void navigator.clipboard?.writeText(full).then(() => setFullCopied(true))}
            data-testid="v2-address-full-copy"
          >
            {fullCopied ? t("v2.app.copied") : t("v2.short.copyFull")}
          </button>
          <p className="text-xs text-p01-text-dim">{t("v2.short.note")}</p>
        </>
      )}
    </div>
  );
}

/**
 * Next to the wallet button: copies the clickable link of the user's Styx address (founder 2026-10-07), once the core
 * has one; its short link once made (founder 2026-10-16).
 */
function CopyAddressButton() {
  const t = useT();
  const { wallet } = usePayV2();
  const [copied, setCopied] = useState(false);
  let address: string | null = null;
  try {
    address = wallet?.address?.() || null;
  } catch {
    address = null;
  }
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  // verify3 F16: drawing the header puts nothing (the live link or none); the click is the user action that may
  const short = useShortLink("address", address);
  if (!address) return null;
  async function copy() {
    const full = payShareUrl("address", address!, window.location.origin);
    await copyWhenReady((async () => (wallet?.shortLink ? await wallet.shortLink("address", address!, { make: true }).catch(() => null) : null) ?? short ?? full)());
    setCopied(true);
  }
  return (
    <button
      type="button"
      className="styx-app-wallet"
      aria-label={copied ? t("v2.app.copiedAddress") : t("v2.app.copyAddress")}
      title={t("v2.app.copyAddress")}
      onClick={() => void copy()}
    >
      <Copy className="h-3.5 w-3.5" aria-hidden="true" /> {copied ? t("v2.app.copiedAddress") : t("v2.app.copyAddressShort")}
    </button>
  );
}

/** v2 subscriptions when the integration provides them (their own switch), else the subscriptions already held. */
function SubscriptionsTab(props: { meta: string; owner: PublicKey; connection: Connection }) {
  const t = useT();
  const v2 = useSubscriptionsV2();
  if (v2) return <SubscriptionsV2Pane view="subscribe" />;
  // Like Receive: what this build has not connected is said once, at the top of the tab.
  return (
    <div className="space-y-4">
      <p className="text-xs text-p01-text-muted" data-testid="v2-subs-off">
        {t("v2.app.subsOff")}
      </p>
      <SubscriptionsPanel compact meta={props.meta} owner={props.owner} connection={props.connection} />
    </div>
  );
}
