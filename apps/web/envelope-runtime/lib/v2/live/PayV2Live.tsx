"use client";

/**
 * The real client core behind the classic /app with the v2 switch on (lib/pay-v2/wire.ts PayV2Context): the wasm
 * prover in a web worker, the vault in IndexedDB with the backup medium the user picks, the mirror and the relayer of
 * this deployment (over OHTTP when it is configured, else plainly with the notice that the relayer sees the IP), the
 * pool read from the chain, the connected wallet as the deposit signer, and the held v1 notes from the privacy worker
 * for migrate_v1, found only when the user asks (founder 2026-10-15: "Look for my old v1 funds", v1Funds; the v1 pool
 * scan read about 527 sealed reads at every cold open). Nothing here runs with the switch off: PayApp mounts it only
 * when isStyxV2().
 *
 * Plug and play (founder 2026-10-07 point 78): a device whose earlier store holds no private balance gets one made
 * and opened by pool-core (openPrivateBalance, recoverable mode, no setup step, no backup file), sealed under the
 * local key PayApp derives from the "Sign to create your keys" signature, one store per wallet address, the completed
 * mirror windows kept in a store of their own. A balance made the earlier way (the setup dialog, a backup file) keeps
 * opening as before.
 *
 * Words mode (founder picks 2026-10-15; wallet-2026-11-04): with `words`, no wallet at all. The balance's store and
 * local key come from the 24 words (pool-core easy.ts wordsSession, openWordsBalance): made silently for new words,
 * reopened or brought back from the pool for typed ones. No v1 funds, no deposit from a wallet.
 *
 * Option d (same picks): every balance gets one-time deposits (pool-core chain/oneTimeSigner.ts), the default of the
 * screens: a Solana Pay request any wallet or exchange pays, then the deposit leaves from that one-time address. The
 * connected wallet's deposit stays as the fallback (depositSigner).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PublicKey, Transaction, type Connection } from "@solana/web3.js";
import {
  connectionPoolChain, createProverClient, createStyxWallet, httpMirror, LANDING_POLL_MS, loadV2WasmInline, observedSlotMs,
  parseRelayerEndpoints, readU64le, relayerRoute, sealedXLockPoster, workerBackend, xLockClient, type FetchLike, type XLockClient,
  type PoolParams,
} from "@protocol-01/pool-core/envelope";
import { oneTimeDepositSource, oneTimeKeys, pdas, rawBatchOfConnection, readPoolAccounts, readTxsAnyVersion, vpDeposit, vpDepositEnvelope, ZK_SHIELDED, type OneTimeSignerOptions, type PoolAccounts } from "@protocol-01/pool-core/envelope/chain";
import { assertDepositTerms, isFixedEnvelopePool } from "@protocol-01/pool-core/envelope/fixed-envelope";
import { findPoolV3 } from "@/lib/privacy/pool/denominatedPool";
import { openPrivateBalance, openWordsBalance, restorePrivateBalance, sealClearBalance, sealedRecords, sealedStorage, wordsSession, type OpenOptions, type PrivateBalance, type WordsSession } from "@protocol-01/pool-core/envelope/easy";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { PayV2Context, type PayV2Value } from "@/envelope-runtime/lib/pay-v2/wire";
import type { DepositSigner, OneTimeDepositView, OneTimeFundingView, PrivateBalanceView } from "@/envelope-runtime/lib/pay-v2/core";
import { fundingStore } from "@/envelope-runtime/lib/v2/live/oneTimeFunding";
import { chosenMedium } from "@/envelope-runtime/lib/v2/live/backupMedia";
import { idbStore, memoryRawStore } from "@/envelope-runtime/lib/v2/live/idbStore";
import { ADDRESS_KEY, FLOW_RECORD_KEY, liveWallet, meteredMirror, MIRROR_TIMEOUT_MS, SCHEDULE_KEY, timedFetch, type LiveWallet } from "@/envelope-runtime/lib/v2/live/adapter";
import { lazyV1Bridge } from "@/envelope-runtime/lib/v2/live/v1Bridge";
import { onionEndpoints, torBaseOnce } from "@/lib/net/torRoute";
import { ENVELOPE_READS, linksGeneration, noteLinksGeneration, onLinksGeneration, pageReadRoute, readRouteBase } from "@/lib/net/readRoute";
import { powFetch } from "@protocol-01/pool-core/envelope/transport/pow";
import { workerPowSolver } from "@/envelope-runtime/lib/v2/live/powSolver";
import { envelopeRoutes, ohttpRouteFromEnv, withTorNotice } from "@/envelope-runtime/lib/v2/live/ohttpRoute";
import { gridSync, watchLast } from "@/envelope-runtime/lib/v2/live/gridSync";
import { trialMark } from "@/envelope-runtime/lib/v2/trialClock";

const SYNC_MS = 20_000;
/** the store of a private balance made the earlier way (setup dialog, backup file), one per browser */
const EARLIER_STORE = "styx-envelope-devnet-earlier";
/** the completed mirror windows (public, the same for every wallet), kept for every balance of this browser */
const WINDOWS_STORE = "styx-envelope-devnet-windows-527429030";

/** The plug-and-play balance of one wallet on this device: its own store, named by a short hash of the address. */
export function balanceStoreName(owner: string): string {
  return `styx-envelope-devnet-pb-${bytesToHex(sha256(utf8ToBytes(`P01/v2/store:${owner}`))).slice(0, 16)}`;
}

export function v2Era(): bigint {
  return 0n;
}

/**
 * The only service requests of the envelope wallet: this site's /envelope-service/api/v2/ (or, under Tor, the same
 * paths on our relayer's .onion, v1-route 2026-12-03: an onion of the build's relayer list only), a POST only as a
 * sealed request, a GET only of a public answer (the mirror) unless the build has the sealed route.
 */
export const browserFetch: FetchLike = async (url, init) => {
  const endpoint = new URL(url);
  const ourOnion = endpoint.protocol === "http:" && onionEndpoints(process.env.NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS ?? "").some((b) => new URL(b).origin === endpoint.origin);
  const local = endpoint.origin === location.origin || ourOnion;
  if (!local || !endpoint.pathname.startsWith("/envelope-service/api/v2/") ||
      (init?.method === "POST" && endpoint.pathname !== "/envelope-service/api/v2/ohttp")) throw new Error("Unexpected envelope service route");
  const publicMirrorRead = endpoint.pathname === "/envelope-service/api/v2/mirror" && (!init?.method || init.method === "GET");
  if (!publicMirrorRead && !ohttpRouteFromEnv(location.origin)) throw new Error("Envelope service unavailable");
  const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers, cache: "no-store" });
  return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() };
};

/**
 * The wallets that sent SOL to `owner` in its last `limit` transactions (system transfers into it). fix3: every
 * transaction version is read, in the one batch getParsedTransactions made, through the same connection (pool-core
 * chain/txLogs.ts readTxsAnyVersion): at version 0, one v1 transaction among them (anyone can send one) threw, and the
 * deposit kept no funder. Any failure throws, and the core records the funders as unknown, never as none.
 */
export async function fundersOf(connection: Pick<Connection, "getSignaturesForAddress" | "rpcEndpoint">, owner: PublicKey, limit = 50): Promise<string[]> {
  const me = owner.toBase58();
  const sigs = await connection.getSignaturesForAddress(owner, { limit }, "confirmed");
  const txs = (await readTxsAnyVersion(rawBatchOfConnection(connection), sigs.map((x) => x.signature), { encoding: "jsonParsed", commitment: "confirmed" })) as ({ transaction?: { message?: { instructions?: unknown[] } } } | null)[];
  const out = new Set<string>();
  for (const tx of txs) {
    for (const ix of tx?.transaction?.message?.instructions ?? []) {
      const parsed = (ix as { program?: string; parsed?: { type?: string; info?: { source?: string; destination?: string } } }).parsed;
      const prog = (ix as { program?: string }).program;
      if (prog === "system" && parsed?.info?.destination === me && parsed.info.source && parsed.info.source !== me) out.add(parsed.info.source);
    }
  }
  return [...out];
}

/** The error of a deposit that failed before its broadcast, flagged for pool-core (DepositSigner.sendDeposit). */
export function markNotSent(e: unknown): Error {
  const err = e instanceof Error ? e : new Error(String(e));
  try {
    Object.defineProperty(err, "depositNotSent", { value: true, enumerable: true });
  } catch {
    // a frozen error from a wallet adapter: wrap it, keeping its message for the error mapping
    return Object.assign(new Error(err.message, { cause: err }), { depositNotSent: true });
  }
  return err;
}

/** The connected wallet signs one vp_deposit per door (the deposit is public: its amount and time). */
export function walletDepositSigner(o: { connection: Connection; owner: PublicKey; era: bigint; signOne: (tx: Transaction) => Promise<Transaction>; signAll?: ((txs: Transaction[]) => Promise<Transaction[]>) | null }): DepositSigner {
  const signAll = o.signAll;
  function transaction(pa: PoolAccounts, door: bigint, x: Uint8Array, expectedEnvelopeFee?: bigint, expectedPrepaid?: bigint) {
    assertDepositTerms(door, expectedEnvelopeFee, pa, expectedPrepaid);
    const limbs = [0, 1, 2, 3].map((i) => readU64le(x, 8 * i));
    const ixs = expectedEnvelopeFee === undefined ? vpDeposit(o.owner, pa, door, limbs)
      : vpDepositEnvelope(o.owner, pa, door, expectedEnvelopeFee, limbs, expectedPrepaid);
    return new Transaction().add(...ixs);
  }
  return {
    address: o.owner.toBase58(),
    // WP10d point 54: who funded this deposit wallet, read from its own recent history (the RPC already reads this
    // wallet); kept in the local vault only, so the wallet can warn before an exit or a claim back to one of them
    funders: () => fundersOf(o.connection, o.owner),
    // privacy-2026-11 fix 2: read at the click of a scheduled send only, next to the deposit's own reads of this wallet
    lamports: async () => BigInt(await o.connection.getBalance(o.owner, "confirmed")),
    // several doors under one wallet approval: one vp_deposit transaction each (the pool takes one per transaction)
    ...(signAll ? {
      async sendDeposits(items: { door: bigint; x: Uint8Array; expectedEnvelopeFee?: bigint; expectedPrepaid?: bigint }[]) {
        const pa = await readPoolAccounts(o.connection, o.era);
        const bh = await o.connection.getLatestBlockhash("confirmed");
        const txs = items.map((it) => {
          const tx = transaction(pa, it.door, it.x, it.expectedEnvelopeFee, it.expectedPrepaid);
          tx.feePayer = o.owner;
          tx.recentBlockhash = bh.blockhash;
          return tx;
        });
        trialMark("phantom.request");
        const signed = await signAll(txs);
        trialMark("phantom.signed");
        const sigs: string[] = [];
        for (const s of signed) {
          const sig = await o.connection.sendRawTransaction(s.serialize());
          const res = await o.connection.confirmTransaction({ signature: sig, ...bh }, "confirmed");
          if (res.value.err) throw new Error("a deposit failed on chain");
          sigs.push(sig);
          trialMark("deposit.confirmed", sig);
        }
        return sigs;
      },
    } : {}),
    async sendDeposit(door, x, expectedEnvelopeFee, expectedPrepaid) {
      let signed: Transaction;
      let bh: Awaited<ReturnType<Connection["getLatestBlockhash"]>>;
      try {
        const pa = await readPoolAccounts(o.connection, o.era);
        const tx = transaction(pa, door, x, expectedEnvelopeFee, expectedPrepaid);
        bh = await o.connection.getLatestBlockhash("confirmed");
        tx.feePayer = o.owner;
        tx.recentBlockhash = bh.blockhash;
        trialMark("phantom.request");
        signed = await o.signOne(tx);
        trialMark("phantom.signed");
      } catch (e) {
        // [2026-10-09] Nothing was broadcast (the wallet refused, often for lack of SOL): pool-core's deposit() then
        // lets the next deposit go at once instead of after the one-hour spacing (DepositSigner.sendDeposit).
        throw markNotSent(e);
      }
      const sig = await o.connection.sendRawTransaction(signed.serialize());
      const res = await o.connection.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      if (res.value.err) throw new Error("the deposit failed on chain");
      trialMark("deposit.confirmed", sig);
      return sig;
    },
  };
}

/**
 * sdkv2-2026-10-17: the private balance of a partner site's frame (components/embed/EmbedFrame): no wallet in the frame,
 * a store of its own in that site's partitioned storage, made from the words styx.cash/app handed over
 * (lib/embed/pairing.ts) and sealed there under the frame's local key. Never shown; no deposit, no v1 funds.
 */
export interface FrameBalance {
  storeName: string;
  /** the partner balance's words from /app, until the store holds it */
  words: string[] | null;
}

/** what the screens use of an open core (createStyxWallet's, or the plug-and-play balance's) */
interface AttachedCore {
  connect(a: string): void;
  on(l: (e: { kind: string }) => void): () => void;
  preload?(): Promise<void>;
  replica?: { checkpoints: readonly { slot: bigint; unixTs: bigint }[] };
}

export default function PayV2Live(props: {
  /**
   * privacy-2026-11 fix 11 (plan review P7): the v1 identity (its meta) of the connected wallet, for "Look for my old v1
   * funds" only: it asks the older pools' signature when it is not given yet. The private balance opens with its own
   * signature alone; absent (a partner frame, the pairing page), there is no v1 search
   */
  v1Identity?: (() => Promise<string | null>) | null;
  /** the connected wallet; null in a partner frame (`frame`) */
  owner: PublicKey | null;
  connection: Connection;
  signOne: ((tx: Transaction) => Promise<Transaction>) | null;
  signAll?: ((txs: Transaction[]) => Promise<Transaction[]>) | null;
  /** plug and play: the local key from the wallet's signature (memory only); null = the balance waits for it */
  localKey?: Uint8Array | null;
  /** a fresh signature of the connected wallet, checked against the local key (before the 24 words are shown) */
  confirmWallet?: (() => Promise<boolean>) | null;
  /** decision 80: asks the private balance's own signature (again); with it, there is no setup step at all */
  openWithSignature?: (() => Promise<boolean>) | null;
  signing?: boolean;
  /** sdkv2: a partner site's frame balance (with a local key of the frame's own); absent everywhere else */
  frame?: FrameBalance | null;
  /** words mode: the balance of these 24 words, no wallet (owner null); its store and local key come from the words */
  words?: WordsSession | null;
  /**
   * words mode: a restore from other words opens THEIR balance in place of this one (a session of their own: their
   * store, their local key), never rewrites this store under these words' key
   */
  onWords?: ((s: WordsSession) => void) | null;
  children: ReactNode;
}) {
  const { owner, connection, signOne, signAll, localKey, frame, words } = props;
  const [live, setLive] = useState<LiveWallet | null>(null);
  const [version, setVersion] = useState(0);
  const [plugged, setPlugged] = useState<{ cannotOpen: boolean; waiting?: boolean } | null>(null);
  const [opening, setOpening] = useState(true);
  const [relayReady, setRelayReady] = useState(false);
  const [mirrorUnavailable, setMirrorUnavailable] = useState(false);
  const [envelopePoolBlocked, setEnvelopePoolBlocked] = useState(false);
  const [openAttempt, setOpenAttempt] = useState(0);
  const openRef = useRef(props.openWithSignature);
  openRef.current = props.openWithSignature;
  const pbRef = useRef<PrivateBalance | null>(null);
  const v1Ref = useRef<ReturnType<typeof lazyV1Bridge> | null>(null);
  const ownerKey = owner?.toBase58() ?? "";
  // privacy-2026-11 fix 11: the v1 identity the search was given, read by the v1 bridge when it is used (a v1 identity
  // given later reopens nothing); kept with the wallet it was given for, never read for another one
  const metaRef = useRef<{ owner: string; meta: string } | null>(null);
  const identityRef = useRef(props.v1Identity);
  identityRef.current = props.v1Identity;
  const restoreRef = useRef<((words: string[]) => Promise<void>) | null>(null);
  // sdkv2-2026-10-17: opens a partner site's balance from its words with this page's deps (/app only)
  const partnerRef = useRef<((words: string[]) => Promise<{ wallet: LiveWallet; close(): void }>) | null>(null);
  const confirmRef = useRef(props.confirmWallet);
  confirmRef.current = props.confirmWallet;
  const frameStore = frame?.storeName ?? null;
  const frameWords = frame?.words ?? null;
  const wordsRef = useRef(words ?? null);
  wordsRef.current = words ?? null;
  const onWordsRef = useRef(props.onWords ?? null);
  onWordsRef.current = props.onWords ?? null;
  const wordsStore = words ? "styx-envelope-devnet-" + words.storeName : null;
  // option d: the funding the one-time deposit shows now (one at a time), for the screens
  const [fund] = useState(fundingStore);
  const [funding, setFunding] = useState<OneTimeFundingView | null>(null);
  useEffect(() => fund.subscribe(() => setFunding(fund.current())), [fund]);

  useEffect(() => {
    let gone = false;
    let stop: (() => void) | null = null;
    let offReads: (() => void) | null = null;
    let relayRetry: ReturnType<typeof setTimeout> | undefined;
    // the connection is being replaced (below): the next run says when the balance is open
    let handover = false;
    const fixedEnvelopes = true;
    if (fixedEnvelopes) {
      setLive(null);
      setPlugged(null);
      setEnvelopePoolBlocked(false);
      setRelayReady(false);
    }
    setOpening(true);
    (async () => {
      const era = v2Era();
      const origin = window.location.origin;
      const earlier = idbStore(EARLIER_STORE);
      // a partner frame keeps its own store only, and opens nothing before /app handed it a balance; words mode too
      const madeEarlier = !frameStore && !wordsStore && !!(await earlier.get("wallet:ms"));
      const frameHolds = frameStore ? !!(await idbStore(frameStore).get("wallet:ms")) : false;
      if (frameStore && !frameHolds && !frameWords) {
        if (!gone) {
          setLive(null);
          setPlugged({ cannotOpen: false, waiting: true });
        }
        return;
      }
      // words mode (wallet-2026-11-04): the store and the local key come from the 24 words, never from a wallet
      const session = wordsStore ? wordsRef.current : null;
      const key = session ? session.localKey : localKey;
      // decision 80: no setup step; until the private balance's signature is given the card says so and asks again.
      // privacy-2026-11 fix 4: a balance made the earlier way waits for it too (it is sealed under it below), and no
      // balance is made any more without it (the earlier flow made one with its master secret in clear). Words mode
      // has its key from the words, so it never waits for a signature
      if (!key) {
        if (!gone) {
          setLive(null);
          setPlugged({ cannotOpen: false, waiting: true });
        }
        return;
      }
      // privacy-2026-11 fix 4 (plan review W5): a balance made the earlier way (2026-10-07) kept its master secret in
      // clear, and any wallet on this device opened it. Sealed now under the local key of the wallet that opens it,
      // crash-safe (pool-core sealClearBalance); one sealed under another wallet's key is that wallet's: this wallet
      // opens its own balance. A words session never seals it (madeEarlier is false in words mode, above)
      const earlierOurs = madeEarlier && (await sealClearBalance(earlier, key)) !== "other";
      const plug = !earlierOurs;
      const store = plug ? idbStore(frameStore ?? wordsStore ?? balanceStoreName(ownerKey)) : earlier;
      const medium = chosenMedium(store);
      const v1 = lazyV1Bridge(() => (metaRef.current?.owner === ownerKey ? metaRef.current.meta : null), ownerKey);
      // Under Tor (founder 2026-10-04 points 26 and 27) the relayer, the reads and the mirror are our .onion endpoint.
      const tor = await torBaseOnce();
      // point 86: on our read route (no WebSocket) the landings come from a polled feed, read only while one is awaited.
      // v1-route 2026-12-03: the sealed-only route of the envelope pages (the same one WalletProvider sealedReads made)
      const reads = pageReadRoute(tor, ENVELOPE_READS);
      // tor-2026-10-14: a Connection of another read route is being replaced by the one of the route the detection
      // picked; this run neither reads nor subscribes on it (a subscription there opened WebSockets for the life of
      // the page), the next run opens the balance on the new one
      if (reads && readRouteBase(connection.rpcEndpoint) !== null && connection.rpcEndpoint !== reads.endpoint) {
        handover = true;
        return;
      }
      const routed = !!reads && connection.rpcEndpoint === reads.endpoint;
      // point 86: on our read route the landings come from a polled feed; speed2-2026-10-15: every LANDING_POLL_MS (1 s)
      const source = connectionPoolChain(connection, era, routed ? { pollLogsMs: LANDING_POLL_MS } : {});
      let envelopeDenied = false;
      const profileError = () => Object.assign(new Error("Envelope pool profile could not be verified"), { code: "envelope-profile" });
      const chain = fixedEnvelopes ? {
        ...source,
        async params() {
          if (gone || envelopeDenied) throw profileError();
          try {
            const current = await source.params();
            if (!gone && !envelopeDenied && isFixedEnvelopePool(current)) return current;
          } catch { /* An unreadable pool has no verified profile. */ }
          envelopeDenied = true;
          if (!gone) setEnvelopePoolBlocked(true);
          throw profileError();
        },
      } : source;
      const readsKind = routed ? () => reads!.kind() : undefined;
      // the route line follows a fall back of the reads to the site's plain proxy
      if (routed) offReads = reads!.onKind(() => setVersion((n) => n + 1));
      let chainParams: PoolParams | null = null;
      try {
        chainParams = await chain.params();
      } catch {
        if (fixedEnvelopes) return;
        chainParams = null; // no v2 config on this cluster yet: the screens say the balance is not connected
      }
      // a page that went (or a run replaced by the next) opens no balance: its sync would run to its end unseen
      if (gone) return;
      // v1-route 2026-12-03: under Tor the mirror, the proof of work and the sealed requests go through the .onion's
      // /envelope-service, sealed to the same pinned key as outside Tor (envelopeRoutes); outside Tor nothing changes
      const service = envelopeRoutes(origin, tor);
      const fixedBase = service.base;
      const routes = { mirrorBase: fixedBase, relayerEndpoints: [fixedBase] };
      const endpoints = parseRelayerEndpoints(routes.relayerEndpoints.join(","));
      // WP10c (point 47b): every relayer POST carries the anonymous proof of work, solved in a Web Worker
      const relayFetch = powFetch(browserFetch, workerPowSolver());
      // founder 2026-10-16: short links, put sealed like a submission (the same route, its proof of work), under Tor
      // through the .onion; a build without the OHTTP route makes none (the full link stays the one shown)
      const linkRoute = service.ohttp;
      // Full fragment links open the same deployment. The classic short-link directory belongs to another pool.
      const links = undefined;
      // xlock2-2026-10-18: the X lock's sealed POSTs (a lock put, a free link payment's dummy, a cancel), the same
      // route and proof of work; its reads (the popup's app data, a released box) belong to the claiming page
      let xlock: XLockClient | undefined;
      try {
        xlock = linkRoute ? xLockClient({ post: sealedXLockPoster(linkRoute, relayFetch), read: null }) : undefined;
      } catch {
        xlock = undefined; // a key config that does not match its pin
      }
      // the mirror read in time (a window that does not answer is tried again); privacy-2026-11 fix 7: the first sync
      // asks the same tail whatever this device holds, so the site cannot date its last session (pool-core catchUpPlan)
      const mirrorFetch: FetchLike = async (url, init) => {
        const response = await browserFetch(url, init);
        if (!gone && (response.ok || response.status === 503)) setMirrorUnavailable(!response.ok);
        return response;
      };
      const timedMirror = httpMirror(routes.mirrorBase, timedFetch(mirrorFetch, MIRROR_TIMEOUT_MS), { tail: true });
      // speed2-2026-10-15 item 1: the core's own ?last answers time the next sync on the mirror's grid (attach)
      let lastSeen: ((epoch: bigint) => void) | null = null;
      const watchedMirror = watchLast(timedMirror, (e) => lastSeen?.(e));
      const deps = {
        w: loadV2WasmInline(),
        // under Tor, double layer (founder 2026-10-10): sealed to the envelope relay through the .onion, so the onion and
        // our site see sealed bodies only, and the route line says Tor (v1-route 2026-12-03); without the OHTTP route a
        // payment is refused (browserFetch posts sealed requests only). No job status here: the classic read route's
        // status would ask the classic worker about an envelope job; the wallet waits on the chain
        relayer: withTorNotice(relayerRoute({ endpoints, ohttp: linkRoute }, relayFetch), !!tor && !!linkRoute),
        prover: createProverClient(workerBackend(() => new Worker(new URL("./prover.worker.ts", import.meta.url), { type: "module" }))),
        chain,
        pool: { config: pdas.config(era).toBytes(), deployment: ZK_SHIELDED.toBytes() },
        // the core leaves out a note it already moved into v2 (its migration entry)
        v1Notes: () => v1.list(),
        v1PoolAccounts: [0.1, 1, 10].flatMap((d) => {
          const p = findPoolV3("SOL", d);
          return p ? [p.poolPDA.toBase58()] : [];
        }),
        v1Prover: v1.prover,
      };

      // A classic worker can answer these HTTP routes too. Only accept the distinct
      // submitter of the isolated devnet deployment, with its own sealed transport.
      if (linkRoute) {
        const checkRelay = async () => {
          try {
            const [key] = await Promise.all([deps.relayer.submitter(), timedMirror.lastCompletedEpoch()]);
            if (!gone) setRelayReady(new PublicKey(key).toBase58() === "BSkRdfdNY4aoYE99szB95wMkzTDAmzChFaRU6ZMoZ4g9");
          } catch {
            if (!gone) relayRetry = setTimeout(checkRelay, 30_000);
          }
        };
        void checkRelay();
      }

      /** the screens around one open core; returns how to stop them */
      function attach(lw: LiveWallet, core: AttachedCore, close: () => void) {
        if (ownerKey) core.connect(ownerKey);
        // the bridge whose notes this core reads (deps.v1Notes): "Look for my old v1 funds" fills it
        v1Ref.current = v1;
        // speed2-2026-10-15 item 3: the relayer's key is read now, at every open (the same for every page), not when a
        // payment leaves; a failed read is read again by the payment
        core.preload?.().catch(() => {});
        const off = core.on((e) => {
          if (["depositConfirmed", "proofStarted", "proofComputed", "transactionSent", "confirmed", "noteReady", "failed"].includes(e.kind)) trialMark(e.kind);
          if (e.kind === "migrationSent") void lw.sync().catch(() => {});
        });
        // founder 2026-10-15: no v1 pool scan at open, for every wallet; it runs on the user's request only (v1Funds)
        lw.view().on((e) => {
          if (e.kind === "walletReady") setVersion((n) => n + 1);
        });
        const timer = setInterval(() => void lw.sync().catch(() => {}), SYNC_MS);
        // founder 2026-10-16: the short links of paid requests and claimed or taken-back link payments are deleted 1 to
        // 5 minutes after the open (drawn), so no delete follows the landing of the payment that ended them
        let stopped = false;
        const clean = setTimeout(() => void Promise.resolve().then(() => lw.cleanShortLinks()).catch(() => {}), 60_000 + Math.floor(Math.random() * 240_000));
        // verify3 F16: the address link is never read back and never put on any signal. A store generation that differs
        // from the one its put was acknowledged under only marks it stale, here, sending nothing; the screens are drawn
        // again and give the full link, and the user's next open or copy of their receive address mints a new one
        const onGeneration = (g: string) => {
          // a failure of this background job (thrown or rejected) never touches the open of the balance
          void Promise.resolve().then(() => lw.generationHint(g)).then((stale) => {
            if (stale && !stopped) setVersion((n) => n + 1);
          }).catch(() => {});
        };
        const offGeneration = onLinksGeneration(onGeneration);
        const seenGeneration = linksGeneration();
        if (seenGeneration) onGeneration(seenGeneration);
        // speed2-2026-10-15 item 1: and when the mirror's grid says a window is due (gridSync.ts)
        const grid = gridSync({
          probe: () => timedMirror.lastCompletedEpoch(),
          periodMs: () => {
            const ms = observedSlotMs(core.replica?.checkpoints ?? []);
            return ms && chainParams ? ms * chainParams.epochSlots : null;
          },
          sync: () => void lw.sync().catch(() => {}),
        });
        lastSeen = grid.saw;
        return () => {
          clearInterval(timer);
          stopped = true;
          clearTimeout(clean);
          offGeneration();
          grid.stop();
          lastSeen = null;
          off();
          close();
        };
      }

      if (!plug) {
        // a private balance made the earlier way: the setup dialog creates or unlocks it, with its backup medium
        const metered = meteredMirror(watchedMirror);
        // privacy-2026-11 fix 4: its rows read through the seal, the screens' records sealed under the same key
        const core = createStyxWallet({ ...deps, storage: sealedStorage(store, key), media: [medium], mirror: metered.mirror });
        const lw = await liveWallet({ core, chainParams, medium, store, records: sealedRecords(store, key), meter: metered.meter, reads: readsKind, links, generation: linksGeneration, xlock });
        if (gone) return;
        stop = attach(lw, core, () => core.lock());
        setPlugged(null);
        setLive(lw);
        return;
      }

      // sdkv2-2026-10-17: a partner site's balance, re-derived here from this balance's words: kept in memory only
      // (never a store of its own on this device), its sync reading the same kept windows; closed by its caller
      if (!frameStore)
        partnerRef.current = async (words) => {
          const mem = memoryRawStore();
          // never this balance's v1 notes: they are not the partner balance's
          const pb = await restorePrivateBalance({ deps: { ...deps, v1Notes: () => [], mirror: watchedMirror }, storage: mem, windows: idbStore(WINDOWS_STORE), localKey: crypto.getRandomValues(new Uint8Array(32)), words });
          const lw = await liveWallet({ core: pb.wallet, chainParams, medium: chosenMedium(mem), store: mem, plug: pb, reads: readsKind });
          const timer = setInterval(() => void lw.sync().catch(() => {}), SYNC_MS);
          return { wallet: lw, close: () => { clearInterval(timer); pb.close(); } };
        };

      // plug and play: made or opened by pool-core, no step; the module counts and keeps the windows itself
      // words mode: no v1 notes (they belong to a wallet's v1 identity)
      const open: OpenOptions = { deps: { ...deps, mirror: watchedMirror, ...(session ? { v1Notes: () => [] } : {}) }, storage: store, windows: idbStore(WINDOWS_STORE), localKey: key };
      // the screens around the private balance; the balance itself is closed only when this unmounts
      const show = async (pb: PrivateBalance) => {
        if (gone) return pb.close();
        stop?.();
        pbRef.current = pb;
        const lw = await liveWallet({ core: pb.wallet, chainParams, medium, store, plug: pb, reads: readsKind, links, generation: linksGeneration, xlock });
        if (gone) return;
        stop = attach(lw, pb.wallet, () => {});
        setPlugged({ cannotOpen: false });
        setLive(lw);
      };
      restoreRef.current = async (words) => {
        const pb = pbRef.current;
        // the balance made here is replaced only while it holds nothing; one this signature cannot open must open
        // under the words (pool-core refuses, with a code, before anything changes)
        if (pb && !pb.canRestore()) throw Object.assign(new Error("this private balance holds notes or requests"), { code: "not-empty" });
        // words mode: the store and the local key belong to the session's words, so other words open as a session of
        // their own (refused here, with pool-core's code, when they are not 24 valid words); the same words: nothing to do
        if (session) {
          const next = wordsSession({ words });
          if (next.storeName === session.storeName) return;
          if (!onWordsRef.current) throw Object.assign(new Error("this words balance cannot switch here"), { code: "not-ready" });
          onWordsRef.current(next);
          return;
        }
        if (pb) await pb.restore(words);
        const next = pb ?? (await restorePrivateBalance({ ...open, words }));
        // the screens' own keys of the balance that was here (its static address, a scheduled send, the flow record):
        // sealed, they went with it (pool-core PrivateBalance.records); in clear (152598c2, not moved yet), here
        for (const k of [ADDRESS_KEY, SCHEDULE_KEY, FLOW_RECORD_KEY]) await store.delete(k).catch(() => {});
        await show(next);
      };
      try {
        // a partner frame's first open: the balance /app derived for this site, from its words; words mode: the store of
        // these words, else a new balance made from them, else (typed words) brought back from the pool
        await show(
          await (session
            ? openWordsBalance({ ...open, session })
            : frameStore && !frameHolds && frameWords
              ? restorePrivateBalance({ ...open, words: frameWords })
              : openPrivateBalance(open)),
        );
      } catch (e) {
        if ((e as { name?: string } | null)?.name !== "WrongLocalKeyError") throw e;
        // kept here under another signature of this wallet: only its 24 words open it
        if (!gone) setPlugged({ cannotOpen: true });
      }
    })()
      .catch(() => { if (!gone) setLive(null); })
      .finally(() => !gone && !handover && setOpening(false));
    return () => {
      gone = true;
      clearTimeout(relayRetry);
      stop?.();
      offReads?.();
      pbRef.current?.close();
      pbRef.current = null;
      v1Ref.current = null;
      restoreRef.current = null;
      partnerRef.current = null;
    };
  }, [ownerKey, connection, localKey, frameStore, frameWords, wordsStore, openAttempt]);

  const privateBalance = useMemo((): PrivateBalanceView | null => {
    if (!plugged) return null;
    const pb = () => {
      if (!pbRef.current) throw new Error("the private balance is not open");
      return pbRef.current;
    };
    if (plugged.waiting) {
      return {
        cannotOpen: false,
        signToOpen: async () => void (await openRef.current?.()),
        signing: !!props.signing,
        backup: () => ({ wordsNoted: true, urgent: false }),
        confirm: async () => false,
        words: async () => [],
        markWordsNoted: async () => {},
        canRestore: () => false,
        restore: async () => {
          throw Object.assign(new Error("not open yet"), { code: "not-open" });
        },
      };
    }
    return {
      cannotOpen: plugged.cannotOpen,
      backup: () => pb().backup(),
      // words mode: whoever has this page open opened it with the words; there is no wallet to ask
      confirm: async () => (wordsStore ? true : confirmRef.current ? confirmRef.current() : false),
      ...(wordsStore ? { wordsMode: true } : {}),
      words: () => pb().words(),
      markWordsNoted: () => pb().markWordsNoted(),
      canRestore: () => (pbRef.current ? pbRef.current.canRestore() : plugged.cannotOpen),
      restore: (words) => {
        if (!restoreRef.current) return Promise.reject(new Error("not ready"));
        return restoreRef.current(words);
      },
    };
    // `version` and `live` re-create it after a restore
  }, [plugged, live, version, props.signing, wordsStore]);

  // option d: the one-time deposits of this balance, read and sent on this page's connection (the read route under Tor)
  const oneTime = useMemo((): Omit<OneTimeDepositView, "funding"> => {
    const o: OneTimeSignerOptions = { connection, era: v2Era(), show: (req) => fund.show(req), funders: (a) => fundersOf(connection, new PublicKey(a)) };
    return {
      source: oneTimeDepositSource(o),
      resume: (id, accepted) => {
        if (!live) return Promise.reject(new Error("the private balance is not open"));
        return live.view().resumeOneTime(id, oneTimeKeys(o), accepted);
      },
    };
  }, [connection, fund, live]);

  const value = useMemo((): PayV2Value => {
    if (envelopePoolBlocked) {
      return { wallet: null, depositSigner: null, setup: null, privateBalance: null, opening: false, retryEnvelopePool: () => setOpenAttempt(n => n + 1) };
    }
    if (!live) return { wallet: null, depositSigner: null, setup: null, privateBalance, opening };
    return {
      relayReady,
      mirrorUnavailable,
      wallet: live.view(),
      setup: live.setup,
      privateBalance,
      // the same scan the page made at every open until 2026-10-15; the notes it finds are the core's v1 notes (the one
      // balance, migrate_v1), exactly as before
      v1Funds: frameStore || wordsStore ? undefined : {
        async find() {
          const v1 = v1Ref.current;
          if (!v1) throw new Error("the private balance is not open");
          // privacy-2026-11 fix 11: the older pools' signature is asked here, on this request only
          if (!v1.ready()) {
            const m = (await identityRef.current?.()) ?? null;
            if (!m) throw Object.assign(new Error("the older pools' signature was not given"), { code: "v1-identity" });
            metaRef.current = { owner: ownerKey, meta: m };
          }
          const notes = await v1.refresh();
          setVersion((n) => n + 1);
          return { count: notes.length, lamports: notes.reduce((s, n) => s + n.lamports, 0n) };
        },
      },
      depositSigner: relayReady && signOne && owner ? walletDepositSigner({ connection, owner, era: v2Era(), signOne, signAll: signAll ?? null }) : null,
      // a partner frame deposits nothing (its funding is a payment from /app)
      oneTimeDeposit: null,
      partnerBalance: frameStore
        ? null
        : {
            async open(words) {
              if (!partnerRef.current) throw new Error("the private balance is not open");
              const p = await partnerRef.current(words);
              return { wallet: p.wallet.view(), close: p.close };
            },
          },
    };
    // `version` re-creates the view after an unlock so the screens re-plan with the open wallet
  }, [live, version, signOne, signAll, connection, ownerKey, privateBalance, opening, frameStore, wordsStore, oneTime, funding, envelopePoolBlocked, relayReady, mirrorUnavailable]);

  return <PayV2Context.Provider value={value}>{props.children}</PayV2Context.Provider>;
}
