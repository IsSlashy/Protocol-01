"use client";

/**
 * /sdk-demo, the developer playground, in the language of the front end Spizz
 * made for Styx (styx-fe, src/sdk), 2026-09-30: the masthead on paper, with no
 * scene, as Spizz's, the install line and its chips, the tabs in a bar that
 * holds under the header (the open one filled in ink), each tab's panel with
 * its mono eyebrow, ruled boxes, steps drawn as ink blocks joined like the
 * pool diagram's channels, code on ink.
 *
 * WHAT THIS PAGE DOES NOT TOUCH (logic, byte for byte from the page before):
 *
 *  - the page-local P01WalletProvider (NOT the global wallet provider) and the
 *    exported useP01Wallet, both consumed by the sections in this file
 *  - the late-injection wallet detection (immediate check + 100/500/1000/2000ms
 *    re-checks + the FROZEN "protocol01#initialized" event)
 *  - the trusted-only eager reconnect, which is what restores the
 *    "already subscribed" button state on reload
 *  - the direct calls to https://api.devnet.solana.com (the balance read,
 *    requestAirdrop, the post-airdrop refresh) and the real 0.001 SOL devnet
 *    self-transfer signed through window.protocol01. The balance is read on a
 *    press only: see "THE WALLET IS NAMED ON A PRESS" in DevnetSection.
 *  - GET /api/whitelist (wallet in a header), POST /api/whitelist (three
 *    fields only: wallet, email, projectName) and the NEXT_PUBLIC_DISCORD_WEBHOOK
 *    mirror
 *  - the 'SUCCESS: ' / 'ERROR: ' prefixes on airdropStatus and paymentStatus:
 *    those strings are control flow, not copy
 *  - P01_TREASURY, `Protocol 01 - <tier>` (the subscribe payload merchantName
 *    AND the already-subscribed matcher read the same literal),
 *    intervalToSeconds, PRIVACY_PRESET / PRIVACY_OFF, and the 0.01 SOL demo
 *    amount
 *  - the section ids of the access form (#sdk-access-*)
 *
 * WHAT CHANGED BESIDES THE LOOK (the redesign's claims survey, H1 to H11):
 *
 *  - the "Stream SDK" tab is the Subscriptions tab: the stream and whitelist
 *    programs were closed on devnet and deleted on 2026-09-23 (docs/CLAIMS.md
 *    K133, K134), and P01SDK, verifyDeveloperAccess, useStreams and
 *    STREAM_PROGRAM_ID exist nowhere in packages/*. Its samples now call what
 *    exists: Protocol01 and the React components of p01-js, and
 *    listVaultsForRetailer, hasActiveVaultAccessForVault and claimPeriod of
 *    merchant-sdk, against the vaults of zk_shielded;
 *  - the Styx wallet extension is said to be paused wherever the page needs it
 *    (its released build makes proofs the current verifier rejects, README);
 *  - no absolute the program cannot keep: one operator key can upgrade it, and
 *    a copied pause or resume proof can be replayed by another key (K33, K103);
 *  - no real company named in a negative line, no "closed ecosystem";
 *  - npm's versions are named as older than this repository's (README).
 *
 * Tabs stay plain buttons, not an ARIA tablist: the suites query them with
 * getByRole('button', { name: … }) and the label must remain the button's only
 * accessible text. The arrow keys, Home and End move between them, as in
 * Spizz's tab list. Only the active panel mounts, so switching tabs resets
 * that panel's local state; the tests depend on the other panels' text being
 * absent.
 */

import React, { useState, useEffect, useCallback, useRef, createContext, useContext, type KeyboardEvent } from "react";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { useT } from "@/i18n";
import StyxShell from "../_styx/StyxShell";
import ContentMast from "../_content/ContentMast";
import "./sdk.css";

// ============ P-01 Wallet Provider (Native) ============
// Direct integration with Protocol 01 wallet - no other wallets allowed

interface SubscriptionOptions {
  recipient: string;
  merchantName: string;
  merchantLogo?: string;
  tokenMint?: string;
  amountPerPeriod: number;
  periodSeconds: number;
  maxPeriods?: number;
  description?: string;
  // Privacy preferences selected on the site. Forwarded to the wallet so the
  // approval popup mirrors them (it shows them read-only, see ApproveSubscription).
  amountNoise?: number;        // +/-% variance on each charge
  timingNoise?: number;        // +/-hours jitter on payment time
  useStealthAddress?: boolean; // unique receiving address per payment
}

// Tolerant shape. The wallet returns its raw stored subscriptions, whose field
// names have varied across versions (name vs merchantName, status vs isActive).
interface WalletSubscription {
  id: string;
  name?: string;
  merchantName?: string;
  recipient: string;
  status?: 'active' | 'paused' | 'cancelled';
  isActive?: boolean;
  origin?: string;
}

interface P01WalletContextType {
  connected: boolean;
  connecting: boolean;
  publicKey: string | null;
  walletAvailable: boolean;
  /**
   * How many times Connect was PRESSED and answered, on this page load. The
   * trusted-only reconnect on load never counts: it is the page acting, not the
   * visitor. DevnetSection reads the balance once per press and never for the
   * silent reconnect (SDKDemoPageNetwork.test.tsx).
   */
  connectPresses: number;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  signMessage: (message: string) => Promise<string | null>;
  signAndSendTransaction: (transaction: unknown) => Promise<string | null>;
  subscribe: (options: SubscriptionOptions) => Promise<{ subscriptionId: string; address: string } | null>;
  getSubscriptions: () => Promise<WalletSubscription[]>;
}

const P01WalletContext = createContext<P01WalletContextType>({
  connected: false,
  connecting: false,
  publicKey: null,
  walletAvailable: false,
  connectPresses: 0,
  connect: async () => {},
  disconnect: async () => {},
  signMessage: async () => null,
  signAndSendTransaction: async () => null,
  subscribe: async () => null,
  getSubscriptions: async () => [],
});

export const useP01Wallet = () => useContext(P01WalletContext);

// Type for window.protocol01
interface Protocol01Provider {
  isProtocol01: boolean;
  isConnected: boolean;
  publicKey: { toBase58: () => string } | null;
  connect: (options?: { onlyIfTrusted?: boolean }) => Promise<{ publicKey: { toBase58: () => string } }>;
  disconnect: () => Promise<void>;
  signMessage: (message: Uint8Array, display?: 'utf8' | 'hex') => Promise<{ signature: Uint8Array; publicKey: { toBase58: () => string } }>;
  signAndSendTransaction: (transaction: unknown) => Promise<{ signature: string }>;
  signTransaction: (transaction: unknown) => Promise<unknown>;
  subscribe: (options: {
    recipient: string;
    merchantName: string;
    merchantLogo?: string;
    tokenMint?: string;
    amountPerPeriod: number;
    periodSeconds: number;
    maxPeriods?: number;
    description?: string;
    amountNoise?: number;
    timingNoise?: number;
    useStealthAddress?: boolean;
  }) => Promise<{ subscriptionId: string; address: string }>;
  getSubscriptions: () => Promise<Array<{
    id: string;
    name?: string;
    merchantName?: string;
    recipient: string;
    status?: 'active' | 'paused' | 'cancelled';
    isActive?: boolean;
    origin?: string;
  }>>;
  on: (event: string, callback: (...args: unknown[]) => void) => void;
  off: (event: string, callback: (...args: unknown[]) => void) => void;
}

declare global {
  interface Window {
    protocol01?: Protocol01Provider;
  }
}

function P01WalletProvider({ children }: { children: React.ReactNode }) {
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [walletAvailable, setWalletAvailable] = useState(false);
  const [connectPresses, setConnectPresses] = useState(0);

  // Check if P-01 wallet is available
  useEffect(() => {
    const checkWallet = () => {
      // Check both window.protocol01 and window.solana (P-01 injects both)
      const p01 = window.protocol01;
      const solana = (window as unknown as { solana?: Protocol01Provider }).solana;

      // Use protocol01 if available, fallback to solana if it's P-01
      const provider = p01 || (solana?.isProtocol01 ? solana : null);

      const available = !!provider?.isProtocol01;

      setWalletAvailable(available);

      if (available && provider?.isConnected && provider?.publicKey) {
        setConnected(true);
        setPublicKey(provider.publicKey.toBase58());
      }
    };

    // Check immediately
    checkWallet();

    // Check multiple times as wallet might inject late
    const timeouts = [100, 500, 1000, 2000].map(delay =>
      setTimeout(checkWallet, delay)
    );

    // Listen for wallet injection
    const handleInit = () => {
      checkWallet();
    };
    window.addEventListener("protocol01#initialized", handleInit);

    return () => {
      timeouts.forEach(clearTimeout);
      window.removeEventListener("protocol01#initialized", handleInit);
    };
  }, []);

  // Eager (trusted-only) reconnect on load. Already-approved sites restore the
  // connection without a manual click, and with it, the "already subscribed"
  // button state. Throws (caught) if the site was never approved.
  useEffect(() => {
    if (!walletAvailable || connected) return;
    let cancelled = false;
    (async () => {
      try {
        const result = await window.protocol01?.connect({ onlyIfTrusted: true });
        if (!cancelled && result?.publicKey) {
          setConnected(true);
          setPublicKey(result.publicKey.toBase58());
        }
      } catch {
        // Not previously approved, stay disconnected; user can click Connect.
      }
    })();
    return () => { cancelled = true; };
  }, [walletAvailable, connected]);

  // Listen for wallet events
  useEffect(() => {
    if (!window.protocol01) return;

    const handleConnect = (data: unknown) => {
      const pubkey = (data as { publicKey?: { toBase58: () => string } })?.publicKey;
      if (pubkey) {
        setConnected(true);
        setPublicKey(pubkey.toBase58());
      }
    };

    const handleDisconnect = () => {
      setConnected(false);
      setPublicKey(null);
    };

    const handleAccountChanged = (pubkey: unknown) => {
      if (pubkey && typeof (pubkey as { toBase58?: () => string }).toBase58 === "function") {
        setPublicKey((pubkey as { toBase58: () => string }).toBase58());
      } else {
        setPublicKey(null);
        setConnected(false);
      }
    };

    window.protocol01.on("connect", handleConnect);
    window.protocol01.on("disconnect", handleDisconnect);
    window.protocol01.on("accountChanged", handleAccountChanged);

    return () => {
      window.protocol01?.off("connect", handleConnect);
      window.protocol01?.off("disconnect", handleDisconnect);
      window.protocol01?.off("accountChanged", handleAccountChanged);
    };
  }, [walletAvailable]);

  const connect = useCallback(async () => {
    if (!window.protocol01) {
      throw new Error("Protocol 01 wallet not installed");
    }

    setConnecting(true);
    try {
      const result = await window.protocol01.connect();
      setConnected(true);
      setPublicKey(result.publicKey.toBase58());
      setConnectPresses((n) => n + 1);
    } catch (error) {
      console.error("Failed to connect:", error);
      throw error;
    } finally {
      setConnecting(false);
    }
  }, []);

  const disconnect = useCallback(async () => {
    if (!window.protocol01) return;

    try {
      await window.protocol01.disconnect();
      setConnected(false);
      setPublicKey(null);
    } catch (error) {
      console.error("Failed to disconnect:", error);
    }
  }, []);

  const signMessage = useCallback(async (message: string): Promise<string | null> => {
    if (!window.protocol01) {
      throw new Error("Protocol 01 wallet not installed");
    }

    try {
      const encodedMessage = new TextEncoder().encode(message);
      const result = await window.protocol01.signMessage(encodedMessage, 'utf8');

      // Convert signature to base58 or hex string
      const signatureArray = Array.from(result.signature);
      const signatureHex = signatureArray.map(b => b.toString(16).padStart(2, '0')).join('');

      return signatureHex;
    } catch (error) {
      console.error("Failed to sign message:", error);
      throw error;
    }
  }, []);

  const signAndSendTransaction = useCallback(async (transaction: unknown): Promise<string | null> => {
    if (!window.protocol01) {
      throw new Error("Protocol 01 wallet not installed");
    }

    try {
      const result = await window.protocol01.signAndSendTransaction(transaction);
      return result.signature;
    } catch (error) {
      console.error("Failed to sign and send transaction:", error);
      throw error;
    }
  }, []);

  const subscribe = useCallback(async (options: SubscriptionOptions): Promise<{ subscriptionId: string; address: string } | null> => {
    if (!window.protocol01) {
      throw new Error("Protocol 01 wallet not installed");
    }

    try {
      const result = await window.protocol01.subscribe(options);
      return result;
    } catch (error) {
      console.error("Failed to create subscription:", error);
      throw error;
    }
  }, []);

  const getSubscriptions = useCallback(async (): Promise<WalletSubscription[]> => {
    if (!window.protocol01?.getSubscriptions) return [];
    try {
      const subs = await window.protocol01.getSubscriptions();
      return Array.isArray(subs) ? (subs as WalletSubscription[]) : [];
    } catch (error) {
      console.error("Failed to fetch subscriptions:", error);
      return [];
    }
  }, []);

  return (
    <P01WalletContext.Provider
      value={{
        connected,
        connecting,
        publicKey,
        walletAvailable,
        connectPresses,
        connect,
        disconnect,
        signMessage,
        signAndSendTransaction,
        subscribe,
        getSubscriptions,
      }}
    >
      {children}
    </P01WalletContext.Provider>
  );
}

// ============ Demo Page ============
export default function SDKDemoPage() {
  return (
    <P01WalletProvider>
      <SDKDemoContent />
    </P01WalletProvider>
  );
}

type TabId = "devnet" | "privacy" | "streams" | "widgets" | "buttons" | "cards";

function SDKDemoContent() {
  const [activeTab, setActiveTab] = useState<TabId>("devnet");
  const t = useT();
  const tabsRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  const tabs: { id: TabId; label: string }[] = [
    { id: "devnet", label: t('sdkDemo.tabDevnet') },
    { id: "privacy", label: t('sdkDemo.tabPrivacy') },
    { id: "streams", label: t('sdkDemo.tabStreams') },
    { id: "widgets", label: t('sdkDemo.tabWidgets') },
    { id: "buttons", label: t('sdkDemo.tabButtons') },
    { id: "cards", label: t('sdkDemo.tabCards') },
  ];

  function select(id: TabId) {
    setActiveTab(id);
    // With the bar holding under the header, the new panel should open at its
    // start, not where the last one was.
    // Only when the panel's start has scrolled up under the bar.
    const bar = tabsRef.current;
    const panel = panelRef.current;
    if (!bar || !panel) return;
    const barBottom = bar.getBoundingClientRect().bottom;
    const panelTop = panel.getBoundingClientRect().top;
    if (panelTop < barBottom - 1) {
      window.scrollTo({ top: window.scrollY + panelTop - barBottom, behavior: "auto" });
    }
  }

  // The arrow keys, Home and End move between tabs.
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex(({ id }) => id === activeTab);
    const moves: Record<string, number> = {
      ArrowRight: index + 1,
      ArrowLeft: index - 1,
      Home: 0,
      End: tabs.length - 1,
    };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const { id } = tabs[(next + tabs.length) % tabs.length];
    select(id);
    document.getElementById(`sdk-tab-${id}`)?.focus();
  }

  return (
    <StyxShell>
      <ContentMast
        waves="corner"
        size="short"
        overline={t('sdkDemo.heroKicker')}
        title={t('sdkDemo.headerTitle')}
        lede={t('sdkDemo.heroSubtitle')}
        aside={
          <div className="styx-admission">
            <p className="styx-admission-title">{t('sdkDemo.admissionTitle')}</p>
            <p className="styx-admission-body">
              {t('sdkDemo.noRefundTitle')} &middot; {t('sdkDemo.noRefundDesc')}
            </p>
          </div>
        }
      />

      {/* The install line, with what it is. */}
      <section className="styx-sdk-install" aria-label={t('sdkDemo.installTitle')}>
        <div className="styx-container styx-sdk-install-inner">
          <ul className="styx-sdk-chips">
            <li className="styx-chip">
              <span className="styx-dot" aria-hidden="true" />
              {t('sdkDemo.tabDevnet')}
            </li>
            {/* sdkDemo.beta, not the "100% Serverless" this chip once said: the
                access form below POSTs to /api/whitelist and mirrors the request
                to a Discord webhook. */}
            <li className="styx-chip">{t('sdkDemo.beta')}</li>
            <li className="styx-chip">{t('sdkDemo.onChainVerification')}</li>
          </ul>
          <CodeBlock
            title={t('sdkDemo.installCodeTitle')}
            code="pnpm add @protocol-01/specter-sdk @protocol-01/p01-js"
          />
          <p className="styx-sdk-note">{t('sdkDemo.installNote')}</p>
        </div>
      </section>

      <div
        ref={tabsRef}
        className="styx-tabs styx-sdk-tabs"
        role="group"
        aria-label={t('sdkDemo.headerTitle')}
        onKeyDown={onKeyDown}
      >
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              id={`sdk-tab-${tab.id}`}
              type="button"
              onClick={() => select(tab.id)}
              data-active={isActive ? "true" : undefined}
              aria-pressed={isActive}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <section ref={panelRef} id="sdk-panel" className="styx-sdk-panel">
        <div className="styx-container">
          {activeTab === "devnet" && <DevnetSection />}
          {activeTab === "privacy" && <PrivacySDKSection />}
          {activeTab === "streams" && <StreamSDKSection />}
          {activeTab === "widgets" && <WidgetsSection />}
          {activeTab === "buttons" && <ButtonsSection />}
          {activeTab === "cards" && <CardsSection />}
        </div>
      </section>
    </StyxShell>
  );
}

// ============ Shared parts ============

/** The head of a tab's panel: its number and name, then its title and lede. */
function PanelHead({
  numeral,
  label,
  title,
  lede,
}: {
  numeral: string;
  label: string;
  title: string;
  lede?: React.ReactNode;
}) {
  return (
    <div className="styx-sdk-panel-head">
      <p className="styx-eyebrow">
        <span>{numeral}</span>
        <span>{label}</span>
      </p>
      <h2 className="styx-sdk-title">{title}</h2>
      {lede ? <p className="styx-sdk-lede">{lede}</p> : null}
    </div>
  );
}

/** A titled part of a panel, with a line on what it is for. */
function Block({
  title,
  note,
  children,
}: {
  title: string;
  note?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <section className="styx-sdk-section">
      <h3>{title}</h3>
      {note ? <p className="styx-sdk-note">{note}</p> : null}
      {children}
    </section>
  );
}

/** A ruled box, with a head when it has a title. */
function Box({
  title,
  note,
  children,
}: {
  title?: string;
  note?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="styx-sdk-box">
      {title ? (
        <div className="styx-sdk-box-head">
          <h3>{title}</h3>
          {note ? <p className="styx-sdk-note">{note}</p> : null}
        </div>
      ) : null}
      <div className="styx-sdk-box-body">{children}</div>
    </section>
  );
}

/** A few numbered steps in a row, ink blocks joined like the pool diagram's channels. */
function Steps({
  title,
  steps,
  note,
}: {
  title: string;
  steps: { title: string; note?: string }[];
  note: string;
}) {
  return (
    <figure className="styx-sdk-steps">
      <figcaption className="styx-overline">{title}</figcaption>
      <ol>
        {steps.map((step, index) => (
          <li key={step.title}>
            <span className="styx-sdk-steps-n">{String(index + 1).padStart(2, "0")}</span>
            <span className="styx-sdk-steps-title">{step.title}</span>
            {step.note ? <span className="styx-sdk-steps-note">{step.note}</span> : null}
          </li>
        ))}
      </ol>
      <p className="styx-sdk-note">{note}</p>
    </figure>
  );
}

// ============ Privacy SDKs Section ============
function PrivacySDKSection() {
  const t = useT();

  const packages = [
    { name: "@protocol-01/specter-sdk", desc: t('sdkDemo.sdkSpecterDesc') },
    { name: "@protocol-01/auth-sdk", desc: t('sdkDemo.sdkAuthDesc') },
    { name: "@protocol-01/p01-js", desc: t('sdkDemo.sdkP01JsDesc') },
    { name: "@protocol-01/rpc-config", desc: t('sdkDemo.sdkRpcConfigDesc') },
  ];

  // zk-sdk, zkspl-sdk and privacy-toolkit were dropped from this tab on
  // 2026-09-23 with their source.
  const stack = [
    { title: t('sdkDemo.archClientSdks'), note: "specter · p01-js · auth" },
    { title: t('sdkDemo.archProofLayer'), note: "STARK · Poseidon · Merkle" },
    { title: t('sdkDemo.archOnChain'), note: "Solana devnet" },
  ];

  return (
    <div className="styx-sdk-stack">
      <PanelHead
        numeral="02"
        label={t('sdkDemo.tabPrivacy')}
        title={t('sdkDemo.privacySdksTitle')}
        lede={t('docs.heroSubtitle')}
      />

      <ul className="styx-sdk-packages">
        {packages.map((sdk) => (
          <li key={sdk.name}>
            <span className="styx-sdk-package">{sdk.name}</span>
            <span className="styx-sdk-package-note">{sdk.desc}</span>
          </li>
        ))}
      </ul>

      <Block
        title={t('sdkDemo.stealthTitle')}
        note={`${t('sdkDemo.sdkSpecterDesc')} · ${t('docs.sections.stealthAddresses.detail4')}`}
      >
        <CodeBlock
          title={t('sdkDemo.stealthCodeTitle')}
          code={`import { generateStealthAddress, deriveStealthPrivateKey } from '@protocol-01/specter-sdk';

// Sender: a one-time address for the recipient, from their meta-address.
// An st:02 meta-address adds an ML-KEM-768 key (FIPS 203) to the X25519
// one, and the shared secret mixes both; every key behind it still comes
// from the recipient's Ed25519 wallet. Off-chain, in the sender's client.
const { address, ephemeralPubKey, kemCiphertext } = generateStealthAddress(recipientMetaAddress);

// Pay the one-time address. The transfer itself is an ordinary Solana
// transaction, signed with Ed25519 by the sender's own wallet.
await transfer(connection, payer, address, amount);

// Recipient: the ephemeral key and the KEM ciphertext travel out of band
// (the sealed string the app shows). With them, the viewing key and the
// ML-KEM secret key, the spending key of that one address is derived
// locally. Nothing is scanned on chain.
const keypair = deriveStealthPrivateKey(
  spendingPubKey, viewingPrivateKey, ephemeralPubKey, kemSecretKey, kemCiphertext,
);`}
        />
      </Block>

      <Steps title={t('sdkDemo.archTitle')} steps={stack} note={t('sdkDemo.proofNote')} />

      <Block title={t('sdkDemo.installTitle')}>
        <CodeBlock
          title={t('sdkDemo.installCodeTitle')}
          code={`# Stealth addresses and the service registry (retired 2026-10-16, v1 only)
pnpm add @protocol-01/specter-sdk

# Pay button, subscription widgets, wallet provider (p01-js retired 2026-10-16, v1 only)
pnpm add @protocol-01/p01-js @protocol-01/rpc-config

# Server side for merchants: vaults, claims, license keys (frozen, v1 only)
pnpm add @protocol-01/merchant-sdk

# Optional: Login with P-01
pnpm add @protocol-01/auth-sdk`}
        />
        <p className="styx-sdk-note">{t('sdkDemo.installNote')}</p>
      </Block>
    </div>
  );
}

// ============ Devnet Section ============
function DevnetSection() {
  const t = useT();
  const { publicKey, connected, walletAvailable, connectPresses } = useP01Wallet();
  const [balance, setBalance] = useState<number | null>(null);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [airdropLoading, setAirdropLoading] = useState(false);
  const [airdropStatus, setAirdropStatus] = useState<string | null>(null);
  const [paymentLoading, setPaymentLoading] = useState(false);
  const [paymentStatus, setPaymentStatus] = useState<string | null>(null);

  /**
   * THE WALLET IS NAMED ON A PRESS, ONCE PER PRESS, AND NEVER ON A TIMER.
   *
   * Sweep round 1 of logs8, fix lane 2. This section used to read the balance as
   * soon as it saw a wallet and again every 10 s. The provider above reconnects
   * silently when this origin was approved before (in the pay app, or by an
   * earlier Connect here), so a visitor with the P01 extension who merely OPENED
   * this page sent a `getBalance` naming their wallet, from their IP, to the
   * public devnet RPC (a provider other than this deployment's own), and then
   * sent it again every 10 s for as long as the tab stayed open: IP, wallet and
   * dwell time, with no click at all (probe: logs8/r1-network/
   * probes-run2-sdkdemo.log, requests at t = 1, 11, 21, 31 s).
   *
   * The silent reconnect stays: it sends nothing off the device by itself and it
   * is what restores the "already subscribed" button state on a reload. What
   * changed is who asks for the balance: a press of Connect, of Refresh beside
   * the balance, of the airdrop or of the test payment; one read each. Pinned by
   * `__tests__/pages/SDKDemoPageNetwork.test.tsx`.
   */
  const currentKey = useRef(publicKey);
  currentKey.current = publicKey;

  const readBalance = useCallback(async () => {
    const key = publicKey;
    if (!key) return;
    setBalanceLoading(true);
    try {
      const response = await fetch(`https://api.devnet.solana.com`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getBalance',
          params: [key],
        }),
      });
      const data = await response.json();
      // The extension may have switched accounts while this was in flight: an
      // answer about the old wallet is not this wallet's balance.
      if (currentKey.current !== key) return;
      if (data.result?.value !== undefined) {
        setBalance(data.result.value / 1_000_000_000); // Convert lamports to SOL
      }
    } catch {
      // The row keeps its dash; Refresh asks again. Nothing is logged: the
      // error object of a failed fetch carries the request, and the request
      // names the wallet.
    } finally {
      setBalanceLoading(false);
    }
  }, [publicKey]);

  // One read per Connect PRESS. `servedPress` starts at zero and the silent
  // reconnect never moves `connectPresses`, so a reload that reconnects by
  // itself reads nothing; an account switched inside the extension blanks the
  // row (a balance belongs to one wallet) and waits for a press too.
  const servedPress = useRef(0);
  useEffect(() => {
    setBalance(null);
    if (!connected || !publicKey) return;
    if (connectPresses === servedPress.current) return;
    servedPress.current = connectPresses;
    void readBalance();
  }, [connected, publicKey, connectPresses, readBalance]);

  const requestAirdrop = async () => {
    if (!publicKey) return;

    setAirdropLoading(true);
    setAirdropStatus(null);

    try {
      const response = await fetch(`https://api.devnet.solana.com`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'requestAirdrop',
          params: [publicKey, 1_000_000_000], // 1 SOL
        }),
      });
      const data = await response.json();

      if (data.error) {
        throw new Error(data.error.message || 'Airdrop failed');
      }

      setAirdropStatus(`SUCCESS: Airdrop complete! TX: ${data.result?.slice(0, 16)}...`);

      // Refresh balance after a delay: one read, for the press that asked for
      // the airdrop.
      setTimeout(() => void readBalance(), 3000);
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      setAirdropStatus(`ERROR: ${msg}`);
    } finally {
      setAirdropLoading(false);
    }
  };

  const sendTestPayment = async () => {
    if (!window.protocol01 || !connected || !publicKey) return;

    setPaymentLoading(true);
    setPaymentStatus(null);

    try {
      // Build and send a REAL 0.001 SOL self-transfer on devnet, signed and
      // broadcast through the Protocol 01 extension (window.protocol01
      // .signAndSendTransaction), a genuine on-chain interaction, not a mock.
      const connection = new Connection("https://api.devnet.solana.com", "confirmed");
      const owner = new PublicKey(publicKey);
      const { blockhash } = await connection.getLatestBlockhash("finalized");

      const tx = new Transaction({ feePayer: owner, recentBlockhash: blockhash }).add(
        SystemProgram.transfer({
          fromPubkey: owner,
          toPubkey: owner,
          lamports: Math.round(0.001 * LAMPORTS_PER_SOL),
        })
      );

      const { signature } = await window.protocol01.signAndSendTransaction(tx);
      setPaymentStatus(`SUCCESS: Sent on devnet. TX: ${signature.slice(0, 24)}...`);
      // The 10 s poll used to pick the new balance up. One read, for this press.
      setTimeout(() => void readBalance(), 3000);
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Unknown error";
      setPaymentStatus(`ERROR: ${msg}`);
    } finally {
      setPaymentLoading(false);
    }
  };

  const statusLine = (status: string) => (
    <p className={status.startsWith('SUCCESS') ? 'styx-form-ok styx-sdk-status' : 'styx-form-error styx-sdk-status'}>
      {status}
    </p>
  );

  return (
    <div className="styx-sdk-stack">
      <PanelHead
        numeral="01"
        label={t('sdkDemo.tabDevnet')}
        title={t('sdkDemo.devnetTitle')}
        lede={t('sdkDemo.devnetDesc')}
      />

      {/* The three steps carry their own numbers in the dictionary. */}
      <div className="styx-sdk-grid-3">
        <Box title={t('sdkDemo.connectWalletTitle')}>
          {!walletAvailable ? (
            <>
              <p className="styx-sdk-body">{t('sdkDemo.walletNotDetected')}</p>
              <p className="styx-sdk-note">{t('sdkDemo.walletNotDetectedHint')}</p>
            </>
          ) : !connected ? (
            <>
              <p className="styx-sdk-body">{t('sdkDemo.connectToStart')}</p>
              <P01WalletButton variant="primary" size="lg" />
            </>
          ) : (
            <>
              <div className="styx-row">
                <span className="styx-row-key">{t('sdkDemo.connectedAddress')}</span>
                <span className="styx-row-leader" />
                <span className="styx-row-value">{publicKey}</span>
              </div>
              <div className="styx-row">
                <span className="styx-row-key">{t('sdkDemo.devnetBalance')}</span>
                <span className="styx-row-leader" />
                <span className="styx-row-value">
                  {balance !== null ? `${balance.toFixed(4)} SOL` : balanceLoading ? '...' : '—'}
                </span>
                {/* The balance is asked for, not polled: see readBalance. */}
                <button
                  type="button"
                  onClick={() => void readBalance()}
                  disabled={balanceLoading}
                  className="styx-btn-ghost styx-sdk-refresh"
                  aria-label={`${t('sdkDemo.devnetBalance')}: ${t('pay.subs.refresh')}`}
                >
                  {t('pay.subs.refresh')}
                </button>
              </div>
              <p className="styx-form-ok styx-sdk-status">{t('sdkDemo.walletConnectedDevnet')}</p>
            </>
          )}
        </Box>

        <Box title={t('sdkDemo.getDevnetSolTitle')}>
          {!connected ? (
            <p className="styx-sdk-note">{t('sdkDemo.connectWalletFirst')}</p>
          ) : (
            <>
              <p className="styx-sdk-body">{t('sdkDemo.devnetFaucetDesc')}</p>
              <button
                type="button"
                onClick={requestAirdrop}
                disabled={airdropLoading}
                className="styx-btn styx-sdk-wide"
              >
                {airdropLoading ? (
                  <>
                    <LoadingSpinner />
                    {t('sdkDemo.requestingAirdrop')}
                  </>
                ) : (
                  t('sdkDemo.requestAirdrop')
                )}
              </button>
              {airdropStatus && statusLine(airdropStatus)}
            </>
          )}
        </Box>

        <Box title={t('sdkDemo.testSigningTitle')}>
          {!connected ? (
            <p className="styx-sdk-note">{t('sdkDemo.connectWalletFirst')}</p>
          ) : (
            <>
              <p className="styx-sdk-body">{t('sdkDemo.testSigningDesc')}</p>
              <button
                type="button"
                onClick={sendTestPayment}
                disabled={paymentLoading}
                className="styx-btn styx-sdk-wide"
              >
                {paymentLoading ? (
                  <>
                    <LoadingSpinner />
                    {t('sdkDemo.waitingApproval')}
                  </>
                ) : (
                  t('sdkDemo.signTestMessage')
                )}
              </button>
              {paymentStatus && statusLine(paymentStatus)}
            </>
          )}
        </Box>
      </div>

      {/* Where this actually runs. */}
      <p className="styx-sdk-network">
        <span>
          {t('sdkDemo.networkLabel')}{' '}
          <strong className="styx-sdk-live">{t('sdkDemo.solanaDevnet')}</strong>
        </span>
        <span>{t('sdkDemo.rpcLabel')}</span>
      </p>
    </div>
  );
}

// ============ Developer Whitelist ============
// Check whitelist via API (admin-managed)
async function checkWhitelistAPI(walletAddress: string): Promise<boolean> {
  try {
    // The wallet travels in a HEADER, never in the URL: a request line is
    // written down by Vercel's log, an edge cache key, a proxy and a referrer,
    // and the whitelist is a small set, so one line names a developer
    // (SWEEP4 round 1, item 15; `app/api/whitelist/route.ts`).
    const res = await fetch(`/api/whitelist`, { headers: { "x-p01-wallet": walletAddress } });
    const data = await res.json();
    return data.approved === true;
  } catch (error) {
    console.error("[P-01 SDK] Whitelist check failed:", error);
    return false;
  }
}

// Access request form state
interface AccessRequestForm {
  email: string;
  projectName: string;
  projectDescription: string;
  website: string;
}

// ============ Subscriptions Section (the tab id stays "streams") ============
function StreamSDKSection() {
  const t = useT();
  const { publicKey, connected, walletAvailable } = useP01Wallet();
  const [hasDevAccess, setHasDevAccess] = useState<boolean | null>(null);
  const [showRequestForm, setShowRequestForm] = useState(false);
  const [formSubmitted, setFormSubmitted] = useState(false);
  const [formLoading, setFormLoading] = useState(false);
  const [formData, setFormData] = useState<AccessRequestForm>({
    email: '',
    projectName: '',
    projectDescription: '',
    website: '',
  });

  // Check whitelist via API
  useEffect(() => {
    if (connected && publicKey) {
      setHasDevAccess(null); // Loading state
      checkWhitelistAPI(publicKey).then((approved) => {
        setHasDevAccess(approved);
      });
    } else {
      setHasDevAccess(null);
      setShowRequestForm(false);
      setFormSubmitted(false);
    }
  }, [connected, publicKey]);

  const handleSubmitRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!publicKey || !formData.email || !formData.projectName) return;

    setFormLoading(true);
    try {
      // Save to API (will show in admin panel)
      await fetch('/api/whitelist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          wallet: publicKey,
          email: formData.email,
          projectName: formData.projectName,
        }),
      });

      // Also send to Discord webhook for notification
      const webhookUrl = process.env.NEXT_PUBLIC_DISCORD_WEBHOOK;
      if (webhookUrl) {
        await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            embeds: [{
              title: '🔑 New Developer Access Request',
              color: 0x39c5bb,
              fields: [
                { name: 'Wallet', value: `\`${publicKey}\``, inline: false },
                { name: 'Email', value: formData.email, inline: true },
                { name: 'Project', value: formData.projectName, inline: true },
                { name: 'Website', value: formData.website || 'N/A', inline: true },
                { name: 'Description', value: formData.projectDescription || 'N/A', inline: false },
              ],
              timestamp: new Date().toISOString(),
            }],
          }),
        });
      }

      setFormSubmitted(true);
      setShowRequestForm(false);
    } catch (error) {
      console.error('Failed to submit request:', error);
      alert(t('sdkDemo.alertSubmitFailed'));
    } finally {
      setFormLoading(false);
    }
  };

  // What the subscriptions are made of. The first card used to read "100%
  // Serverless / No centralized API"; this component POSTs to /api/whitelist
  // and to a Discord webhook a few lines above, so it states where the calls
  // run instead.
  const features = [
    { title: t('roadmap.devnetOnly'), desc: t('sdkDemo.rpcLabel') },
    { title: t('sdkDemo.featSmartContract'), desc: t('sdkDemo.featOnChainVerif') },
    { title: t('sdkDemo.featWhitelist'), desc: t('sdkDemo.featVerifiedDevs') },
    { title: t('sdkDemo.featClosedCircuit'), desc: t('sdkDemo.featP01Required') },
    { title: t('sdkDemo.featImmutablePricing'), desc: t('sdkDemo.featPricesLocked') },
    { title: t('sdkDemo.featCancelAnytime'), desc: t('sdkDemo.featUserControls') },
  ];

  // The path a subscription's money takes, named for the path.
  const paymentPath = [
    { title: t('sdkDemo.archYourDapp') },
    { title: t('sdkDemo.archSmartContract') },
    { title: t('sdkDemo.archSolana') },
  ];

  return (
    <div className="styx-sdk-stack">
      <PanelHead
        numeral="03"
        label={t('sdkDemo.tabStreams')}
        title={t('sdkDemo.streamTitle')}
        lede={t('sdkDemo.streamDesc')}
      />

      <Box title={t('sdkDemo.simpleTermsTitle')}>
        <p className="styx-sdk-body">
          <strong>{t('sdkDemo.simpleTermsIntro')}</strong>
          {t('sdkDemo.simpleTermsIntroSuffix')}
        </p>
        <div className="styx-sdk-grid-2">
          <div className="styx-sdk-cell">
            <p className="styx-overline">{t('sdkDemo.traditionalSubs')}</p>
            <ul className="styx-points styx-points-hollow">
              {[t('sdkDemo.tradSub1'), t('sdkDemo.tradSub2'), t('sdkDemo.tradSub3')].map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
          <div className="styx-sdk-cell">
            <p className="styx-overline">{t('sdkDemo.withProtocol01')}</p>
            <ul className="styx-points">
              {[t('sdkDemo.p01Sub1'), t('sdkDemo.p01Sub2'), t('sdkDemo.p01Sub3')].map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        </div>
        <p className="styx-sdk-note">
          <span className="styx-sdk-note-tag">{t('sdkDemo.simpleTermsSummaryPrefix')}</span>{' '}
          {t('sdkDemo.priceLockedDesc')}
        </p>
      </Box>

      <ul className="styx-sdk-features">
        {features.map((feature) => (
          <li key={feature.title}>
            <span className="styx-sdk-features-title">{feature.title}</span>
            <span className="styx-sdk-features-note">{feature.desc}</span>
          </li>
        ))}
      </ul>

      <Box title={t('sdkDemo.customerProtectionTitle')}>
        <p className="styx-sdk-body">
          <strong>{t('sdkDemo.customerProtectionIntro')}</strong>
          {t('sdkDemo.customerProtectionDesc1')}
          <strong>{t('sdkDemo.customerProtectionLocked')}</strong>
          {t('sdkDemo.customerProtectionDesc1Suffix')}
        </p>
        <p className="styx-sdk-body">
          {t('sdkDemo.customerProtectionDesc2')}
          <strong>{t('sdkDemo.customerProtectionCannotTouch')}</strong>
          {t('sdkDemo.customerProtectionDesc2Suffix')}
        </p>
        <div className="styx-sdk-grid-3">
          <div className="styx-sdk-cell">
            <p className="styx-overline styx-sdk-mark" data-mark="check">{t('sdkDemo.youCan')}</p>
            <p className="styx-sdk-note">{t('sdkDemo.youCanDesc')}</p>
          </div>
          <div className="styx-sdk-cell">
            <p className="styx-overline styx-sdk-mark" data-mark="check">{t('sdkDemo.devCan')}</p>
            <p className="styx-sdk-note">{t('sdkDemo.devCanDesc')}</p>
          </div>
          <div className="styx-sdk-cell">
            <p className="styx-overline styx-sdk-mark" data-mark="dot">{t('sdkDemo.impossible')}</p>
            <p className="styx-sdk-note">{t('sdkDemo.impossibleDesc')}</p>
          </div>
        </div>
      </Box>

      {/* The developer allowlist: this site's own API, reviewed by a person. */}
      <Box title={t('sdkDemo.devAccessTitle')} note={t('sdkDemo.devAccessDesc')}>
        {!walletAvailable ? (
          <p className="styx-sdk-note">{t('sdkDemo.installWalletToCheck')}</p>
        ) : !connected ? (
          <>
            <p className="styx-sdk-body">{t('sdkDemo.connectToVerify')}</p>
            <P01WalletButton variant="primary" size="lg" />
          </>
        ) : hasDevAccess === null ? (
          <p className="styx-sdk-note styx-sdk-inline">
            <LoadingSpinner />
            {t('sdkDemo.checkingWhitelist')}
          </p>
        ) : hasDevAccess ? (
          <>
            <span className="styx-chip">
              <span className="styx-dot" aria-hidden="true" />
              {t('sdkDemo.devAccessVerified')}
            </span>
            <p className="styx-sdk-note">{t('sdkDemo.devAccessFullAccess')}</p>
          </>
        ) : (
          <>
            <span className="styx-chip">{t('sdkDemo.accessNotGranted')}</span>
            <p className="styx-sdk-note">{t('sdkDemo.walletNotWhitelisted')}</p>

            {formSubmitted ? (
              <div>
                <p className="styx-form-ok">{t('sdkDemo.requestSubmitted')}</p>
                <p className="styx-sdk-note">
                  {t('sdkDemo.requestReviewMsg')}{' '}
                  <a
                    className="styx-link"
                    href="https://discord.gg/EfqnVmb2dV"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t('sdkDemo.fasterResponse')}
                  </a>
                </p>
              </div>
            ) : showRequestForm ? (
              <form onSubmit={handleSubmitRequest} className="styx-stack">
                <div className="styx-field">
                  <label className="styx-label" htmlFor="sdk-access-email">
                    {t('sdkDemo.formEmail')}
                  </label>
                  <input
                    id="sdk-access-email"
                    className="styx-input"
                    type="email"
                    required
                    value={formData.email}
                    onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                    placeholder={t('sdkDemo.formEmailPlaceholder')}
                  />
                </div>
                <div className="styx-field">
                  <label className="styx-label" htmlFor="sdk-access-project">
                    {t('sdkDemo.formProjectName')}
                  </label>
                  <input
                    id="sdk-access-project"
                    className="styx-input"
                    type="text"
                    required
                    value={formData.projectName}
                    onChange={(e) => setFormData({ ...formData, projectName: e.target.value })}
                    placeholder={t('sdkDemo.formProjectPlaceholder')}
                  />
                </div>
                <div className="styx-field">
                  <label className="styx-label" htmlFor="sdk-access-website">
                    {t('sdkDemo.formWebsite')}
                  </label>
                  <input
                    id="sdk-access-website"
                    className="styx-input"
                    type="url"
                    value={formData.website}
                    onChange={(e) => setFormData({ ...formData, website: e.target.value })}
                    placeholder={t('sdkDemo.formWebsitePlaceholder')}
                  />
                </div>
                <div className="styx-field">
                  <label className="styx-label" htmlFor="sdk-access-desc">
                    {t('sdkDemo.formProjectDesc')}
                  </label>
                  <textarea
                    id="sdk-access-desc"
                    className="styx-textarea"
                    value={formData.projectDescription}
                    onChange={(e) => setFormData({ ...formData, projectDescription: e.target.value })}
                    placeholder={t('sdkDemo.formDescPlaceholder')}
                    rows={3}
                    style={{ resize: "vertical" }}
                  />
                </div>
                <div className="styx-btn-row">
                  <button type="button" onClick={() => setShowRequestForm(false)} className="styx-btn-ghost">
                    {t('sdkDemo.cancelBtn')}
                  </button>
                  <button type="submit" disabled={formLoading} className="styx-btn">
                    {formLoading ? t('sdkDemo.submitting') : t('sdkDemo.submitRequest')}
                  </button>
                </div>
                {/* What happens to the request: a person reads it. The POST is
                    plaintext JSON to /api/whitelist, mirrored to a Discord
                    webhook, so the page promises nothing about encryption. */}
                <p className="styx-sdk-note">{t('sdkDemo.requestReviewMsg')}</p>
              </form>
            ) : (
              <div>
                <button type="button" onClick={() => setShowRequestForm(true)} className="styx-btn">
                  {t('sdkDemo.requestDevAccess')}
                </button>
              </div>
            )}

            <div className="styx-row">
              <span className="styx-row-key">{t('sdkDemo.walletLabel')}</span>
              <span className="styx-row-leader" />
              <span className="styx-row-value">{publicKey}</span>
            </div>
          </>
        )}
      </Box>

      {/* 2. p01-js on a merchant's site */}
      <Block title={t('sdkDemo.sdkIntegrationTitle')} note={t('sdkDemo.sdkIntegrationDesc')}>
        <CodeBlock
          title={t('sdkDemo.sdkIntegrationCodeTitle')}
          code={`import { Protocol01 } from '@protocol-01/p01-js';

// A merchant id and a name, no API key: the wallet approves each request.
const p01 = new Protocol01({
  merchantId: 'your-service',
  merchantName: 'Your service',
  network: 'devnet', // devnet is the only deployment there is
});

// p01-js hands every request to the Styx wallet extension, which is paused:
// its released build makes proofs the current verifier rejects.
await p01.connect();`}
        />
      </Block>

      {/* 3. The subscriber side */}
      <Block
        title={t('sdkDemo.createStreamTitle')}
        note={
          <>
            {t('sdkDemo.createStreamDesc')}
            <strong>{t('sdkDemo.createStreamWarning')}</strong>
            {t('sdkDemo.createStreamWarningSuffix')}
          </>
        }
      >
        <p className="styx-sdk-warning">{t('sdkDemo.closedCircuitWarning')}</p>
        <CodeBlock
          title={t('sdkDemo.createStreamCodeTitle')}
          code={`// The subscriber side, from your site: the wallet extension shows the
// terms and the subscriber approves them there.
const sub = await p01.createSubscription({
  amount: 9.99,
  interval: 'monthly',
  description: 'Pro plan',
  suggestedPrivacy: { amountNoise: 5, timingNoise: 2, useStealthAddress: true },
});

// What the vault does on chain (zk_shielded):
// - the rate per period is written into the vault when it is opened;
// - claim_period pays that rate, per accrued period, to the retailer
//   named at creation, and anyone can send it;
// - there is no cancel and no refund: a vault's money only goes to that
//   retailer. A merchant may refund off-band from its own wallet.
// Devnet v1: a copied pause or resume proof can be replayed by another
// key, and one operator key can upgrade the program. Not externally
// audited.`}
        />
      </Block>

      {/* 4. The merchant side */}
      <Block title={t('sdkDemo.onChainVerifTitle')} note={t('sdkDemo.onChainVerifDesc')}>
        <CodeBlock
          title={t('sdkDemo.onChainVerifCodeTitle')}
          code={`import { Connection } from '@solana/web3.js';
import {
  deriveSubscriptionVaultPda,
  hasActiveVaultAccessForVault,
  claimPeriod,
} from '@protocol-01/merchant-sdk';

const connection = new Connection('https://api.devnet.solana.com', 'confirmed');

// Serve a request: read the ONE vault it is about, never the whole book.
const [vault] = deriveSubscriptionVaultPda(retailer, subscriberIdBytes, tokenMint);
const access = await hasActiveVaultAccessForVault(connection, vault, retailer, subscriberIdBytes);
if (!access) throw new Error('no active subscription');

// Get paid: claim every accrued period in one transaction. The program
// pays the retailer named in the vault and nobody else, so any funded
// key can send it.
await claimPeriod(connection, vault, retailer, { payer });`}
        />
      </Block>

      <Steps title={t('sdkDemo.archNoServerTitle')} steps={paymentPath} note={t('sdkDemo.archNoServerDesc')} />

      {/* What the program lets a developer do, and what it does not. */}
      <Box title={t('sdkDemo.securityTitle')} note={t('docs.footerDisclaimer')}>
        <div className="styx-sdk-grid-2">
          <div className="styx-sdk-cell">
            <p className="styx-overline">{t('sdkDemo.whatYouCanDo')}</p>
            {/* sdkDemo.noModifyWithoutPermission and cancelWithoutYou were
                deleted from both dictionaries on 2026-09-30: on devnet v1 a
                published C0 pause or resume proof can be replayed under another
                key (programs/zk_shielded/tests/c0_replay.rs), and one CLI key
                can upgrade the program. Pinned by
                __tests__/pages/SDKDemoSecurityClaims.test.tsx. */}
            <ul className="styx-points">
              <li>{t('sdkDemo.cancelOneClick')}</li>
              <li>{t('sdkDemo.viewPaymentHistory')}</li>
            </ul>
          </div>
          <div className="styx-sdk-cell">
            <p className="styx-overline">{t('sdkDemo.whatDevsCannotDo')}</p>
            <ul className="styx-points styx-points-hollow">
              <li>{t('sdkDemo.raisePrice')}</li>
              <li>{t('sdkDemo.changeBilling')}</li>
              <li>{t('sdkDemo.chargeMore')}</li>
            </ul>
          </div>
        </div>
      </Box>
    </div>
  );
}

// ============ Widgets Section ============
function WidgetsSection() {
  const t = useT();
  return (
    <div className="styx-sdk-stack">
      <PanelHead
        numeral="04"
        label={t('sdkDemo.tabWidgets')}
        title={t('sdkDemo.widgetsTitle')}
        lede={`${t('sdkDemo.widgetsDesc')}${t('sdkDemo.widgetsDescHighlight')}`}
      />

      <Box title={t('sdkDemo.priceLocked')} note={t('sdkDemo.priceLockedDesc')}>
        <DemoSubscriptionWidget />
      </Box>

      <CodeBlock
        title={t('sdkDemo.widgetCodeTitle')}
        code={`import { P01Provider, SubscriptionWidget } from '@protocol-01/p01-js/react';

function PricingPage() {
  return (
    <P01Provider config={{ merchantId: 'your-service', merchantName: 'Your service', network: 'devnet' }}>
      <SubscriptionWidget
        title="Choose your plan"
        tiers={[
          { id: 'basic', name: 'Basic', price: 9.99, interval: 'monthly', features: ['Feature 1', 'Feature 2'] },
          { id: 'pro', name: 'Pro', price: 19.99, interval: 'monthly', popular: true, features: ['All of Basic', 'Feature 3'] },
        ]}
        showPrivacyOptions
        // The wallet extension approves the subscription (it is paused).
        onSuccess={({ tierId, subscriptionId }) => console.log(tierId, subscriptionId)}
      />
    </P01Provider>
  );
}`}
      />
    </div>
  );
}

// ============ Buttons Section ============
function ButtonsSection() {
  const t = useT();
  return (
    <div className="styx-sdk-stack">
      <PanelHead numeral="05" label={t('sdkDemo.tabButtons')} title={t('sdkDemo.tabButtons')} />

      <Block title={t('sdkDemo.walletButtonTitle')} note={t('sdkDemo.walletButtonDesc')}>
        <Box>
          <p className="styx-overline">{t('sdkDemo.clickToConnect')}</p>
          <div className="styx-sdk-button-row">
            <P01WalletButton variant="primary" size="lg" />
            <P01WalletButton variant="secondary" size="md" />
            <P01WalletButton variant="outline" size="sm" />
          </div>
          <p className="styx-overline">{t('sdkDemo.connectedPreview')}</p>
          <div className="styx-sdk-button-row">
            <DemoWalletButton connected address="7xK9f...8c2e" isP01Wallet />
            <DemoWalletButton connected address="3mN2p...4f1a" />
          </div>
        </Box>
        <CodeBlock
          title={t('sdkDemo.walletButtonCodeTitle')}
          code={`import { WalletButton } from '@protocol-01/p01-js/react';

<WalletButton
  variant="primary"
  size="md"
  onConnect={(publicKey) => console.log('Connected:', publicKey)}
  onDisconnect={() => console.log('Disconnected')}
/>`}
        />
      </Block>

      <Block title={t('sdkDemo.paymentButtonTitle')} note={t('sdkDemo.paymentButtonDesc')}>
        <Box>
          <div className="styx-sdk-button-row">
            <DemoPaymentButton amount={9.99} token="USDC" variant="primary" size="lg" />
            <DemoPaymentButton amount={25} token="SOL" variant="secondary" size="md" />
            <DemoPaymentButton amount={100} token="USDC" variant="outline" size="sm" />
          </div>
        </Box>
        <CodeBlock
          title={t('sdkDemo.paymentButtonCodeTitle')}
          code={`import { PaymentButton } from '@protocol-01/p01-js/react';

<PaymentButton
  amount={9.99}
  token="USDC"
  description="Premium feature"
  useStealthAddress
  onSuccess={({ signature, paymentId }) => console.log(paymentId, signature)}
  onError={(error) => console.error(error)}
/>`}
        />
      </Block>

      <Block title={t('sdkDemo.subscriptionButtonTitle')} note={t('sdkDemo.subscriptionButtonDesc')}>
        <Box>
          <div className="styx-sdk-button-row">
            <DemoSubscriptionButton amount={15.99} interval="monthly" variant="primary" />
            <DemoSubscriptionButton amount={149.99} interval="yearly" variant="secondary" />
          </div>
        </Box>
        <CodeBlock
          title={t('sdkDemo.subscriptionButtonCodeTitle')}
          code={`import { SubscriptionButton } from '@protocol-01/p01-js/react';

<SubscriptionButton
  amount={15.99}
  interval="monthly"
  maxPayments={12}
  suggestedPrivacy={{ useStealthAddress: true }}
  onSuccess={({ subscriptionId, signature }) => console.log(subscriptionId, signature)}
/>`}
        />
      </Block>
    </div>
  );
}

// ============ Cards Section ============
function CardsSection() {
  const t = useT();
  return (
    <div className="styx-sdk-stack">
      <PanelHead
        numeral="06"
        label={t('sdkDemo.tabCards')}
        title={t('sdkDemo.subscriptionCardTitle')}
        lede={t('sdkDemo.subscriptionCardDesc')}
      />

      {/* Sample data, and it says so: no real merchant names and no invented
          totals that would read as customer records. */}
      <div className="styx-sdk-cards">
        <DemoSubscriptionCard
          merchantName="Sample merchant 01"
          description="Standard plan"
          amount={15.99}
          interval="monthly"
          status="active"
          nextPayment="in 12 days"
          totalPaid={47.97}
          periodsPaid={3}
          privacyEnabled
        />
        <DemoSubscriptionCard
          merchantName="Sample merchant 02"
          description="Family plan"
          amount={16.99}
          interval="monthly"
          status="paused"
          nextPayment="Paused"
          totalPaid={33.98}
          periodsPaid={2}
        />
        <DemoSubscriptionCard
          merchantName="Sample merchant 03"
          description="Annual plan"
          amount={149.99}
          interval="yearly"
          status="active"
          nextPayment="in 5 days"
          totalPaid={149.99}
          periodsPaid={1}
        />
      </div>

      <CodeBlock
        title={t('sdkDemo.subscriptionCardCodeTitle')}
        code={`import { SubscriptionCard, useP01 } from '@protocol-01/p01-js/react';

// The subscriptions the connected wallet holds with this merchant.
const { subscriptions } = useP01();

// Pause and resume are the only controls: a subscription is a one-way
// prepaid envelope and the protocol cannot refund the subscriber.
<SubscriptionCard
  subscription={subscriptions[0]}
  showPauseResume
  onPauseResume={(id, state) => console.log(id, state)}
/>`}
      />
    </div>
  );
}

// ============ Demo Components ============

// Demo Subscription Widget
function DemoSubscriptionWidget() {
  const t = useT();
  const [selectedTier, setSelectedTier] = useState<string | null>(null);
  const [enablePrivacy, setEnablePrivacy] = useState(true);

  const tiers = [
    {
      id: "basic",
      name: "Basic",
      price: 9.99,
      interval: "monthly",
      features: ["1 Project", "Basic Analytics", "Email Support"],
    },
    {
      id: "pro",
      name: "Pro",
      price: 19.99,
      interval: "monthly",
      popular: true,
      features: ["Unlimited Projects", "Advanced Analytics", "Priority Support", "API Access"],
      trialDays: 14,
    },
    {
      id: "enterprise",
      name: "Enterprise",
      price: 49.99,
      interval: "monthly",
      features: ["Everything in Pro", "Custom Integrations", "Dedicated Manager", "SLA Guarantee"],
    },
  ];

  return (
    <div className="styx-sdk-widget">
      <h3>{t('sdkDemo.choosePlan')}</h3>
      <p className="styx-sdk-note">{t('sdkDemo.freeTrial')}</p>

      {/* Privacy toggle. Not decoration: it selects PRIVACY_PRESET or
          PRIVACY_OFF in the real subscribe() call below. */}
      <button
        type="button"
        onClick={() => setEnablePrivacy(!enablePrivacy)}
        className="styx-btn-ghost styx-sdk-toggle"
        aria-pressed={enablePrivacy}
      >
        {t('sdkDemo.enablePrivacy')}
      </button>

      <div className="styx-sdk-tiers">
        {tiers.map((tier) => (
          <div
            key={tier.id}
            onClick={() => setSelectedTier(tier.id)}
            className={`styx-sdk-tier${tier.popular ? " styx-ink styx-sdk-tier-popular" : ""}`}
            data-selected={selectedTier === tier.id ? "true" : undefined}
          >
            <div className="styx-sdk-tier-head">
              <p className="styx-overline">{tier.name}</p>
              {tier.popular && <span className="styx-chip">{t('sdkDemo.mostPopular')}</span>}
            </div>
            <p className="styx-sdk-tier-price">{tier.price}</p>
            <p className="styx-sdk-tier-interval">USDC/{tier.interval}</p>
            {tier.trialDays && (
              <p className="styx-sdk-tier-trial">
                {tier.trialDays} {t('sdkDemo.dayFreeTrial')}
              </p>
            )}
            <ul className="styx-points">
              {tier.features.map((feature, index) => (
                <li key={index}>{feature}</li>
              ))}
            </ul>
            <TierWalletButton popular={tier.popular} tierName={tier.name} price={tier.price} interval={tier.interval} privacyEnabled={enablePrivacy} />
          </div>
        ))}
      </div>

      {/* Was "100% On-chain · Smart Contract Verified · P01 Wallet Required":
          "Verified" reads as audited, and this page POSTs to two endpoints.
          The two keys left are the two facts. */}
      <p className="styx-sdk-fineprint">
        {t('sdkDemo.solanaDevnet')} &middot; {t('sdkDemo.featP01Required')}
      </p>
    </div>
  );
}

// Size differences only: colour, radius and weight come from styx-btn /
// styx-btn-ghost.
const BTN_SIZE: Record<"sm" | "md" | "lg", string> = {
  sm: "styx-sdk-btn-sm",
  md: "styx-sdk-btn-md",
  lg: "styx-sdk-btn-lg",
};

// Demo Wallet Button
function DemoWalletButton({
  variant = "primary",
  size = "md",
  connected = false,
  address,
  isP01Wallet = false,
}: {
  variant?: "primary" | "secondary" | "outline";
  size?: "sm" | "md" | "lg";
  connected?: boolean;
  address?: string;
  isP01Wallet?: boolean;
}) {
  const t = useT();
  const className = !connected && variant === "primary" ? "styx-btn" : "styx-btn-ghost";

  return (
    <button type="button" className={`${className} ${BTN_SIZE[size]}`}>
      {connected ? (
        <>
          {isP01Wallet && <span className="styx-dot" aria-hidden="true" />}
          <span className="styx-sdk-address">{address}</span>
        </>
      ) : (
        t('sdkDemo.connectWallet')
      )}
    </button>
  );
}

// P-01 Wallet Button - Direct connection to Protocol 01 wallet only
function P01WalletButton({
  variant = "primary",
  size = "md",
}: {
  variant?: "primary" | "secondary" | "outline";
  size?: "sm" | "md" | "lg";
}) {
  const t = useT();
  const { publicKey, connected, connecting, walletAvailable, connect, disconnect } = useP01Wallet();

  const className = variant === "primary" && !connected ? "styx-btn" : "styx-btn-ghost";

  const handleClick = async () => {
    if (!walletAvailable) {
      // Redirect to extension install page or show message
      alert(t('sdkDemo.alertWalletNotInstalled'));
      return;
    }

    if (connected) {
      await disconnect();
    } else {
      try {
        await connect();
      } catch (error) {
        console.error("Connection failed:", error);
      }
    }
  };

  const truncateAddress = (address: string) => {
    return `${address.slice(0, 4)}...${address.slice(-4)}`;
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={connecting}
      className={`${className} ${BTN_SIZE[size]}`}
    >
      {!walletAvailable ? (
        t('sdkDemo.installWallet')
      ) : connecting ? (
        <>
          <LoadingSpinner />
          {t('sdkDemo.connecting')}
        </>
      ) : connected && publicKey ? (
        <span className="styx-sdk-address">{truncateAddress(publicKey)}</span>
      ) : (
        t('sdkDemo.connectP01')
      )}
    </button>
  );
}

// Loading Spinner for buttons. It takes the current text colour, so it works
// on styx-btn and styx-btn-ghost alike, and stands still under reduced motion.
function LoadingSpinner() {
  return (
    <svg className="styx-sdk-spinner" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" strokeLinecap="square" strokeDasharray="32" strokeDashoffset="12" />
    </svg>
  );
}

// Tier Wallet Button - Used in subscription pricing tiers (P-01 only)
// Protocol 01 Treasury address for demo subscriptions (devnet)
const P01_TREASURY = "7YttLkHDoNj9wyDur5pM1ejNaAvT9X4eqaYcHQqtj2G5";

// Privacy preset applied when the on-page "Enable Privacy" toggle is on. These
// are the values the wallet's approval popup will display (read-only). Keep in
// sync with the extension's ApproveSubscription defaults.
const PRIVACY_PRESET = { amountNoise: 5, timingNoise: 2, useStealthAddress: true } as const;
const PRIVACY_OFF = { amountNoise: 0, timingNoise: 0, useStealthAddress: false } as const;

// Convert interval string to seconds
function intervalToSeconds(interval: string): number {
  switch (interval) {
    case "daily": return 86400;           // 1 day
    case "weekly": return 604800;         // 7 days
    case "biweekly": return 1209600;      // 14 days
    case "monthly": return 2592000;       // 30 days
    case "quarterly": return 7776000;     // 90 days
    case "yearly": return 31536000;       // 365 days
    default: return 2592000;              // default monthly
  }
}

function TierWalletButton({ popular = false, tierName = "Basic", price = 9.99, interval = "monthly", privacyEnabled = true }: { popular?: boolean; tierName?: string; price?: number; interval?: string; privacyEnabled?: boolean }) {
  const t = useT();
  const { publicKey, connected, connecting, walletAvailable, connect, subscribe, getSubscriptions } = useP01Wallet();
  const [isSubscribing, setIsSubscribing] = useState(false);
  const [subscribed, setSubscribed] = useState(false);
  const [subscriptionId, setSubscriptionId] = useState<string | null>(null);

  // Restore the "already subscribed" state on load / reconnect. Subscriptions
  // live in the wallet (chrome.storage), so a page reload loses our local
  // `subscribed` flag, re-derive it from the wallet instead of letting the
  // button reset to clickable and allow a duplicate subscription.
  //
  // FROZEN: this label is the same literal as the merchantName sent to
  // subscribe() below. The two must match or the matcher stops recognising a
  // live subscription, so it stays "Protocol 01 - <tier>" through the rebrand.
  const tierLabel = `Protocol 01 - ${tierName}`;
  useEffect(() => {
    if (!connected || !walletAvailable) {
      setSubscribed(false);
      setSubscriptionId(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const subs = await getSubscriptions();
      if (cancelled) return;
      const match = subs.find((s) => {
        const isActive = s.status ? s.status === 'active' : s.isActive !== false;
        const label = s.name || s.merchantName || '';
        return isActive && label === tierLabel && s.recipient === P01_TREASURY;
      });
      if (match) {
        setSubscribed(true);
        setSubscriptionId(match.id);
      }
    })();
    return () => { cancelled = true; };
  }, [connected, walletAvailable, getSubscriptions, tierLabel]);

  const handleClick = async () => {
    if (!walletAvailable) {
      alert(t('sdkDemo.alertWalletNotInstalled'));
      return;
    }

    if (!connected) {
      try {
        await connect();
      } catch (error) {
        console.error("Connection failed:", error);
      }
      return;
    }

    if (!publicKey) {
      alert(t('sdkDemo.alertWalletNotConnected'));
      return;
    }

    // Already connected - create subscription using Stream Secure
    setIsSubscribing(true);
    try {
      // Convert price to lamports (SOL has 9 decimals)
      // For demo, we use 0.01 SOL per period instead of the displayed price
      const amountLamports = Math.floor(0.01 * LAMPORTS_PER_SOL);
      const periodSeconds = intervalToSeconds(interval);

      // Use the wallet's subscribe method - this will:
      // 1. Open the subscription approval popup
      // 2. Store the subscription in the wallet's Stream Secure section
      // 3. Enable automatic recurring payments
      const result = await subscribe({
        recipient: P01_TREASURY,
        merchantName: `Protocol 01 - ${tierName}`,
        amountPerPeriod: amountLamports,
        periodSeconds: periodSeconds,
        maxPeriods: 0, // Unlimited: runs until the deposit is exhausted
        description: `${tierName} Plan - ${price} SOL/${interval} (Demo: 0.01 SOL)`,
        // Forward the on-page privacy selection so the wallet popup mirrors it.
        ...(privacyEnabled ? PRIVACY_PRESET : PRIVACY_OFF),
      });

      if (result) {
        setSubscriptionId(result.subscriptionId);
        setSubscribed(true);

        // Report what actually happened: the wallet stored a subscription. This
        // page has not read the chain, so it does not claim the subscription is
        // active, and it repeats the one-way rule while the reader is here.
        alert(`Subscription recorded in your wallet.\n\nPlan: ${tierName}\nAmount: 0.01 SOL per ${interval} (demo)\nSubscription ID: ${result.subscriptionId.slice(0, 8)}...\n\nOpen the Stream Secure section of your wallet to see it. This is devnet, and the deposit is one-way: there is no cancellation and the protocol cannot refund it.`);
      }
    } catch (error) {
      console.error("Subscription failed:", error);
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      if (errorMessage.includes("rejected")) {
        // User rejected - no error alert needed
      } else if (errorMessage.includes("permission")) {
        alert(t('sdkDemo.alertMissingPermission'));
      } else if (/refresh this page|was updated|context invalidated/i.test(errorMessage)) {
        // Extension was reloaded; this tab's bridge is stale until a page reload.
        alert(errorMessage);
      } else {
        alert(`Subscription failed: ${errorMessage}\n\nPlease try again.`);
      }
    } finally {
      setIsSubscribing(false);
    }
  };

  const truncateAddress = (address: string) => {
    return `${address.slice(0, 4)}...${address.slice(-4)}`;
  };

  const isLoading = connecting || isSubscribing;

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={isLoading || subscribed}
      className={`${popular || subscribed ? "styx-btn" : "styx-btn-ghost"} styx-sdk-wide`}
      data-subscription-id={subscriptionId ?? undefined}
    >
      {!walletAvailable ? (
        t('sdkDemo.installWallet')
      ) : connecting ? (
        <>
          <LoadingSpinner />
          {t('sdkDemo.connecting')}
        </>
      ) : isSubscribing ? (
        <>
          <LoadingSpinner />
          {t('sdkDemo.confirmInWallet')}
        </>
      ) : subscribed ? (
        t('sdkDemo.subscribed')
      ) : connected && publicKey ? (
        <>
          {t('sdkDemo.subscribeWith')}
          <span className="styx-sdk-address">{truncateAddress(publicKey)}</span>
        </>
      ) : (
        t('sdkDemo.connectP01')
      )}
    </button>
  );
}

// Demo Payment Button
function DemoPaymentButton({
  amount,
  token,
  variant = "primary",
  size = "md",
}: {
  amount: number;
  token: string;
  variant?: "primary" | "secondary" | "outline";
  size?: "sm" | "md" | "lg";
}) {
  const t = useT();
  const className = variant === "primary" ? "styx-btn" : "styx-btn-ghost";

  return (
    <button type="button" className={`${className} ${BTN_SIZE[size]}`}>
      {t('sdkDemo.payAmount')} {amount} {token}
    </button>
  );
}

// Demo Subscription Button
function DemoSubscriptionButton({
  amount,
  interval,
  variant = "primary",
}: {
  amount: number;
  interval: string;
  variant?: "primary" | "secondary";
}) {
  const t = useT();
  const className = variant === "primary" ? "styx-btn" : "styx-btn-ghost";

  return (
    <button type="button" className={`${className} ${BTN_SIZE.md}`}>
      {t('sdkDemo.subscribeAmount')} {amount} USDC/{interval}
    </button>
  );
}

// Demo Subscription Card
//
// No Cancel action. The founder ruling is no cancel and no refund, and
// cancel_normal cannot succeed on a live vault, so a Cancel button here would
// advertise a capability the protocol does not have. Pause and resume live in
// the wallet, not on a merchant page.
function DemoSubscriptionCard({
  merchantName,
  description,
  amount,
  interval,
  status,
  nextPayment,
  totalPaid,
  periodsPaid,
  privacyEnabled = false,
}: {
  merchantName: string;
  description: string;
  amount: number;
  interval: string;
  status: "active" | "paused";
  nextPayment: string;
  totalPaid: number;
  periodsPaid: number;
  privacyEnabled?: boolean;
}) {
  const t = useT();

  return (
    <article className="styx-sdk-card">
      <div className="styx-sdk-card-head">
        <div>
          <p className="styx-sdk-card-merchant">{merchantName}</p>
          <p className="styx-sdk-note">{description}</p>
        </div>
        <span className="styx-chip">
          {status === "active" && <span className="styx-dot" aria-hidden="true" />}
          {status}
        </span>
      </div>

      <div className="styx-row">
        <span className="styx-row-key">{t('sdkDemo.amountLabel')}</span>
        <span className="styx-row-leader" />
        <span className="styx-row-value">
          {amount} USDC {t('sdkDemo.perInterval')} {interval}
        </span>
      </div>
      <div className="styx-row">
        <span className="styx-row-key">{t('sdkDemo.nextPaymentLabel')}</span>
        <span className="styx-row-leader" />
        <span className="styx-row-value">{nextPayment}</span>
      </div>
      <div className="styx-row">
        <span className="styx-row-key">{t('sdkDemo.totalPaidLabel')}</span>
        <span className="styx-row-leader" />
        <span className="styx-row-value">
          {totalPaid} USDC / {periodsPaid} {t('sdkDemo.paymentsLabel')}
        </span>
      </div>

      {privacyEnabled && (
        <p className="styx-sdk-card-privacy">
          <span className="styx-chip">{t('sdkDemo.privacyEnabled')}</span>
        </p>
      )}

      <button type="button" className="styx-btn-ghost styx-sdk-card-action">
        {t('sdkDemo.viewDetails')}
      </button>
    </article>
  );
}

// ============ Code Block ============
function CodeBlock({ title, code }: { title: string; code: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  const copyCode = () => {
    navigator.clipboard
      ?.writeText(code)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => {});
  };

  return (
    <div className="styx-code-panel styx-sdk-code">
      <div className="styx-code-head">
        <span>{title}</span>
        <button type="button" onClick={copyCode} className="styx-sdk-copy">
          {copied ? t('sdkDemo.copied') : t('sdkDemo.copy')}
        </button>
      </div>
      {/* Focusable, so a keyboard can scroll a long line sideways. */}
      <pre className="styx-code" tabIndex={0}>
        <code>{code}</code>
      </pre>
    </div>
  );
}
