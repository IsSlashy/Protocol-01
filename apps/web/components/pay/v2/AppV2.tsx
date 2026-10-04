"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Connection, PublicKey, Transaction } from "@solana/web3.js";
import clsx from "clsx";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { formatSol } from "@/lib/pay-v2/amount";
import type { PoolToken } from "@/lib/privacy/pool/denominatedPool";
import PoolPanel from "../PoolPanel";
import SubscriptionsPanel from "../SubscriptionsPanel";
import FreeAmountSend from "./FreeAmountSend";
import RequestBlock from "./RequestBlock";
import SubscriptionsV2Pane, { useSubscriptionsV2 } from "./SubscriptionsV2Pane";
import { formatWait } from "./parts";

/**
 * /app with the v2 switch on (founder 2026-10-04 point 21, "trop d'info"): the private balance and three tabs, Send,
 * Receive and Subscriptions, in the classic style. There is no Shield or Top up tab: a send the private balance does
 * not cover deposits the missing part itself and leaves when the guard allows (FreeAmountSend). The old-note tools
 * sit in one collapsed Advanced section, one line each (PoolPanel `tools`), mounted only once it is opened so their
 * scans never run on a plain visit. Subscriptions shows the v2 flow when the integration provides it, and the
 * existing subscriptions of the older pools otherwise (v2 subscriptions stay behind their own switch).
 */

type V2Tab = "send" | "receive" | "subs";
const TABS: { id: V2Tab; key: string }[] = [
  { id: "send", key: "v2.app.tabSend" },
  { id: "receive", key: "v2.app.tabReceive" },
  { id: "subs", key: "v2.app.tabSubs" },
];

export default function AppV2(props: {
  meta: string;
  owner: PublicKey;
  connection: Connection;
  signOne: ((tx: Transaction) => Promise<Transaction>) | null;
  token: PoolToken;
  /** The connected wallet's button (disconnect), drawn at the end of the tab bar as in the classic app. */
  walletButton: ReactNode;
  onSendBusy?: (busy: boolean) => void;
  onToolsBusy?: (busy: boolean) => void;
}) {
  const t = useT();
  const [tab, setTab] = useState<V2Tab>("send");
  const [visited, setVisited] = useState<ReadonlySet<V2Tab>>(() => new Set<V2Tab>(["send"]));
  const [sendBusy, setSendBusy] = useState(false);
  const [toolsOpened, setToolsOpened] = useState(false);
  useEffect(() => setVisited((prev) => (prev.has(tab) ? prev : new Set([...prev, tab]))), [tab]);
  const { onSendBusy } = props;
  useEffect(() => onSendBusy?.(sendBusy), [sendBusy, onSendBusy]);
  const show = (id: V2Tab) => (tab === id ? undefined : "hidden");

  return (
    <div className="styx-app-ready" data-variant="v2">
      <PrivateBalance />
      <div className="styx-app-toolbar">
        <div className="styx-app-tabs">
          {TABS.map(({ id, key }) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className="styx-app-tab"
              data-active={tab === id ? "true" : undefined}
              aria-current={tab === id ? "true" : undefined}
            >
              {t(key)}
              {id === "send" && sendBusy && <span className="styx-app-busy" role="img" aria-label={t("pay.tabs.busyLabel")} />}
            </button>
          ))}
        </div>
        {props.walletButton}
      </div>

      {visited.has("send") && (
        <div className={clsx("styx-app-pane", show("send"))}>
          <FreeAmountSend onBusyChange={setSendBusy} />
        </div>
      )}
      {visited.has("receive") && (
        <div className={clsx("styx-app-pane space-y-4", show("receive"))}>
          <StyxAddress />
          <RequestBlock />
        </div>
      )}
      {visited.has("subs") && (
        <div className={clsx("styx-app-pane", show("subs"))}>
          <SubscriptionsTab meta={props.meta} owner={props.owner} connection={props.connection} />
        </div>
      )}

      <details
        className="styx-app-more mt-6 text-sm"
        data-testid="v2-advanced"
        onToggle={(e) => {
          if ((e.currentTarget as HTMLDetailsElement).open) setToolsOpened(true);
        }}
      >
        <summary className="cursor-pointer text-xs uppercase tracking-wider text-p01-text-muted hover:text-p01-cyan">
          {t("v2.app.advanced")}
        </summary>
        {toolsOpened && (
          <div className="mt-3">
            <PoolPanel
              tools
              token={props.token}
              meta={props.meta}
              owner={props.owner}
              connection={props.connection}
              signOne={props.signOne}
              onBusyChange={props.onToolsBusy}
            />
          </div>
        )}
      </details>
    </div>
  );
}

/** The private balance, one line, and what is still maturing on a second. */
function PrivateBalance() {
  const t = useT();
  const { wallet } = usePayV2();
  const [tick, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const balance = useMemo(() => {
    try {
      return wallet?.balance() ?? null;
    } catch {
      return null;
    }
  }, [wallet, tick]);
  const ready = balance ? balance.v2.ready + balance.v1.lamports : null;
  const maturing = balance ? balance.v2.maturing.reduce((s, n) => s + n.v, 0n) : 0n;
  const wait = balance && balance.v2.maturing.length ? Math.max(...balance.v2.maturing.map((n) => n.secondsLeft)) : 0;
  return (
    <div className="card mb-4 p-4" data-testid="v2-balance">
      <p className="text-xs uppercase tracking-wider text-p01-text-muted">{t("v2.app.balanceLabel")}</p>
      {ready === null ? (
        <p className="mt-1 text-sm text-p01-text-muted">{t("v2.app.balanceOff")}</p>
      ) : (
        <>
          <p className="mt-1 font-mono text-2xl text-p01-text">{formatSol(ready)} SOL</p>
          {maturing > 0n && (
            <p className="mt-1 text-xs text-p01-text-dim">
              {t("v2.app.balanceMaturing").replace("{amount}", formatSol(maturing)).replace("{wait}", formatWait(wait))}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** The static Styx address, when the core has one (wp9core: not built yet). */
function StyxAddress() {
  const t = useT();
  const { wallet } = usePayV2();
  const [copied, setCopied] = useState(false);
  let address: string | null = null;
  try {
    address = wallet?.address?.() ?? null;
  } catch {
    address = null;
  }
  if (!address) return null;
  return (
    <div className="card space-y-2 p-4">
      <p className="text-xs uppercase tracking-wider text-p01-text-muted">{t("v2.app.addressLabel")}</p>
      <p className="break-all font-mono text-xs text-p01-text">{address}</p>
      <button
        type="button"
        className="btn-secondary px-3 py-1 text-xs"
        onClick={() => void navigator.clipboard?.writeText(address!).then(() => setCopied(true))}
      >
        {copied ? t("v2.app.copied") : t("v2.app.copy")}
      </button>
    </div>
  );
}

/** v2 subscriptions when the integration provides them (their own switch), else the subscriptions already held. */
function SubscriptionsTab(props: { meta: string; owner: PublicKey; connection: Connection }) {
  const v2 = useSubscriptionsV2();
  if (v2) return <SubscriptionsV2Pane view="subscribe" />;
  return <SubscriptionsPanel meta={props.meta} owner={props.owner} connection={props.connection} />;
}
