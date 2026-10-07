"use client";

/**
 * The real client core behind the classic /app with the v2 switch on (lib/pay-v2/wire.ts PayV2Context): the wasm
 * prover in a web worker, the vault in IndexedDB with the backup medium the user picks, the mirror and the relayer of
 * this deployment (over OHTTP when it is configured, else plainly with the notice that the relayer sees the IP), the
 * pool read from the chain, the connected wallet as the deposit signer, and the held v1 notes from the privacy worker
 * for migrate_v1. Nothing here runs with the switch off: PayApp mounts it only when isStyxV2().
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Transaction, type Connection, type PublicKey } from "@solana/web3.js";
import {
  connectionPoolChain, createProverClient, createStyxWallet, httpMirror, loadV2WasmInline, parseRelayerEndpoints,
  readU64le, relayerRoute, workerBackend, type FetchLike, type OhttpRoute, type PoolParams,
} from "@protocol-01/pool-core";
import { pdas, readPoolAccounts, vpDeposit, ZK_SHIELDED } from "@protocol-01/pool-core/chain";
import { findPoolV3 } from "@/lib/privacy/pool/denominatedPool";
import { PayV2Context, type PayV2Value } from "@/lib/pay-v2/wire";
import type { DepositSigner } from "@/lib/pay-v2/core";
import { chosenMedium } from "./backupMedia";
import { idbStore } from "./idbStore";
import { liveWallet, type LiveWallet } from "./adapter";
import { v1Bridge } from "./v1Bridge";
import { routesFor, torBaseOnce } from "@/lib/net/torRoute";
import { httpRelayer } from "@protocol-01/pool-core";
import { powFetch } from "@protocol-01/pool-core/transport/pow";
import { workerPowSolver } from "./powSolver";

const SYNC_MS = 20_000;

export function v2Era(): bigint {
  return BigInt(process.env.NEXT_PUBLIC_P01_V2_ERA || "0");
}

/** The OHTTP route of the build (founder point 9), or null: then the relayer sees the IP and the screens say so. */
export function ohttpFromEnv(origin: string): OhttpRoute | null {
  const relayUrl = process.env.NEXT_PUBLIC_P01_V2_OHTTP_RELAY_URL;
  const keyHex = process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG;
  const pin = process.env.NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN;
  if (!relayUrl || !keyHex || !pin) return null;
  return { relayUrl, keyConfig: Uint8Array.from(Buffer.from(keyHex, "hex")), pin, authority: new URL(origin).host };
}

export const browserFetch: FetchLike = async (url, init) => {
  const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers, cache: "no-store" });
  return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() };
};

/** The wallets that sent SOL to `owner` in its last `limit` transactions (system transfers into it). */
export async function fundersOf(connection: Pick<Connection, "getSignaturesForAddress" | "getParsedTransactions">, owner: PublicKey, limit = 50): Promise<string[]> {
  const me = owner.toBase58();
  const sigs = await connection.getSignaturesForAddress(owner, { limit }, "confirmed");
  const txs = sigs.length ? await connection.getParsedTransactions(sigs.map((x) => x.signature), { maxSupportedTransactionVersion: 0, commitment: "confirmed" }) : [];
  const out = new Set<string>();
  for (const tx of txs) {
    for (const ix of tx?.transaction.message.instructions ?? []) {
      const parsed = (ix as { program?: string; parsed?: { type?: string; info?: { source?: string; destination?: string } } }).parsed;
      const prog = (ix as { program?: string }).program;
      if (prog === "system" && parsed?.info?.destination === me && parsed.info.source && parsed.info.source !== me) out.add(parsed.info.source);
    }
  }
  return [...out];
}

/** The connected wallet signs one vp_deposit per door (the deposit is public: its amount and time). */
export function walletDepositSigner(o: { connection: Connection; owner: PublicKey; era: bigint; signOne: (tx: Transaction) => Promise<Transaction>; signAll?: ((txs: Transaction[]) => Promise<Transaction[]>) | null }): DepositSigner {
  const signAll = o.signAll;
  return {
    address: o.owner.toBase58(),
    // WP10d point 54: who funded this deposit wallet, read from its own recent history (the RPC already reads this
    // wallet); kept in the local vault only, so the wallet can warn before an exit or a claim back to one of them
    funders: () => fundersOf(o.connection, o.owner),
    // several doors under one wallet approval: one vp_deposit transaction each (the pool takes one per transaction)
    ...(signAll ? {
      async sendDeposits(items: { door: bigint; x: Uint8Array }[]) {
        const pa = await readPoolAccounts(o.connection, o.era);
        const bh = await o.connection.getLatestBlockhash("confirmed");
        const txs = items.map((it) => {
          const limbs = [0, 1, 2, 3].map((i) => readU64le(it.x, 8 * i));
          const tx = new Transaction().add(...vpDeposit(o.owner, pa, it.door, limbs));
          tx.feePayer = o.owner;
          tx.recentBlockhash = bh.blockhash;
          return tx;
        });
        const signed = await signAll(txs);
        const sigs: string[] = [];
        for (const s of signed) {
          const sig = await o.connection.sendRawTransaction(s.serialize());
          const res = await o.connection.confirmTransaction({ signature: sig, ...bh }, "confirmed");
          if (res.value.err) throw new Error("a deposit failed on chain");
          sigs.push(sig);
        }
        return sigs;
      },
    } : {}),
    async sendDeposit(door, x) {
      const pa = await readPoolAccounts(o.connection, o.era);
      const limbs = [0, 1, 2, 3].map((i) => readU64le(x, 8 * i));
      const tx = new Transaction().add(...vpDeposit(o.owner, pa, door, limbs));
      const bh = await o.connection.getLatestBlockhash("confirmed");
      tx.feePayer = o.owner;
      tx.recentBlockhash = bh.blockhash;
      const signed = await o.signOne(tx);
      const sig = await o.connection.sendRawTransaction(signed.serialize());
      const res = await o.connection.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      if (res.value.err) throw new Error("the deposit failed on chain");
      return sig;
    },
  };
}

export default function PayV2Live(props: {
  meta: string;
  owner: PublicKey;
  connection: Connection;
  signOne: ((tx: Transaction) => Promise<Transaction>) | null;
  signAll?: ((txs: Transaction[]) => Promise<Transaction[]>) | null;
  children: ReactNode;
}) {
  const { meta, owner, connection, signOne, signAll } = props;
  const [live, setLive] = useState<LiveWallet | null>(null);
  const [version, setVersion] = useState(0);
  const ownerKey = owner.toBase58();

  useEffect(() => {
    let gone = false;
    let stopSync: (() => void) | null = null;
    (async () => {
      const era = v2Era();
      const origin = window.location.origin;
      const store = idbStore("styx-v2-wallet");
      const medium = chosenMedium(store);
      const v1 = v1Bridge(meta, ownerKey);
      const chain = connectionPoolChain(connection, era);
      let chainParams: PoolParams | null = null;
      try {
        chainParams = await chain.params();
      } catch {
        chainParams = null; // no v2 config on this cluster yet: the screens say the balance is not connected
      }
      // Under Tor (founder 2026-10-04 points 26 and 27) the relayer and the mirror are our .onion endpoint.
      const tor = await torBaseOnce();
      const routes = routesFor(tor, { defaultRpc: connection.rpcEndpoint, origin, endpointsCsv: process.env.NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS || origin });
      const endpoints = parseRelayerEndpoints(routes.relayerEndpoints.join(","));
      // WP10c (point 47b): every relayer POST carries the anonymous proof of work, solved in a Web Worker
      const relayFetch = powFetch(browserFetch, workerPowSolver());
      const core = createStyxWallet({
        w: loadV2WasmInline(),
        storage: store,
        media: [medium],
        mirror: httpMirror(routes.mirrorBase, browserFetch),
        relayer: tor
          ? { ...httpRelayer(tor, relayFetch), route: { oblivious: true, notice: "Through Tor: our relayer and the RPC do not see your IP." } }
          : relayerRoute({ endpoints, ohttp: ohttpFromEnv(endpoints[0] ?? origin) }, relayFetch),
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
      });
      const lw = await liveWallet({ core, chainParams, medium, store });
      if (gone) return;
      core.connect(ownerKey);
      const off = core.on((e) => {
        if (e.kind === "migrationSent") void lw.sync().catch(() => {});
      });
      lw.view().on((e) => {
        if (e.kind === "walletReady") {
          setVersion((n) => n + 1);
          void v1.refresh().then(() => setVersion((n) => n + 1)).catch(() => {});
        }
      });
      const timer = setInterval(() => void lw.sync().catch(() => {}), SYNC_MS);
      stopSync = () => {
        clearInterval(timer);
        off();
        core.lock();
      };
      setLive(lw);
    })().catch(() => setLive(null));
    return () => {
      gone = true;
      stopSync?.();
    };
  }, [meta, ownerKey, connection]);

  const value = useMemo((): PayV2Value => {
    if (!live) return { wallet: null, depositSigner: null, setup: null };
    return {
      wallet: live.view(),
      setup: live.setup,
      depositSigner: signOne ? walletDepositSigner({ connection, owner, era: v2Era(), signOne, signAll: signAll ?? null }) : null,
    };
    // `version` re-creates the view after an unlock so the screens re-plan with the open wallet
  }, [live, version, signOne, signAll, connection, ownerKey]);

  return <PayV2Context.Provider value={value}>{props.children}</PayV2Context.Provider>;
}
