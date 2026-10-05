/**
 * migrate_v1 against the LIVE devnet deployment (WP10 step 6; founder 2026-10-04 point 4): a v1 note of a native
 * pool is shielded through the privacy worker, its C7 proof is made in the worker and bound to the migration PDA,
 * our v2 relayer (in process, the code of app/api/v2/migrate) uploads it and submits vp_migrate_v1, and the wallet
 * finds the v2 note it now holds. Nothing goes to anyone by a public v1 withdrawal.
 *
 * INERT unless P01_LIVE_DEVNET=1. It spends devnet SOL (the denomination stays in the v2 pool as the wallet's note).
 *
 *   P01_LIVE_DEVNET=1 P01_LIVE_KEYPAIR=<payer> P01_LIVE_RELAYER_KEY=<relayer key> P01_LIVE_RPC=<devnet url>
 *     P01_LIVE_ALT=<lookup table> P01_LIVE_FIRST_SLOT=<epoch origin> [P01_LIVE_DENOM=0.1]
 *     npx vitest run --config vitest.pool.config.mts lib/v2/live/liveDevnetMigrateV1.test.ts
 */
import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import {
  BUFFER_BYTES, MemoryMedium, MemoryStore, connectionPoolChain, createProverClient, createStyxWallet, inlineBackend, loadV2WasmInline,
} from '@protocol-01/pool-core';
import { pdas, ZK_SHIELDED } from '@protocol-01/pool-core/chain';
import { createService } from '@protocol-01/pool-core/relayer/service';
import { buildDerivationMessage } from '@/lib/privacy/message';
import { assertPayerNotPubliclyNamed } from '@/lib/privacy/pool/publicPayer';
import { configurePoolHandlers, handlePoolRequest } from '@/lib/privacy/worker/poolHandlers';
import { proofFromWorker } from './v1Bridge';
import '@/lib/privacy/pool/liveWorkerShim';

const LIVE = process.env.P01_LIVE_DEVNET === '1';
const RPC = process.env.P01_LIVE_RPC ?? '';
const DEN = Number(process.env.P01_LIVE_DENOM ?? '0.1');
const log = (...a: unknown[]) => { console.log(...a); };
const key = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, 'utf8')) as number[]));

describe.skipIf(!LIVE)('migrate_v1 of a held v1 note on devnet', () => {
  it('shields a v1 note, moves it into v2 through our relayer, and the wallet holds the v2 note', async () => {
    const payer = key(process.env.P01_LIVE_KEYPAIR!);
    assertPayerNotPubliclyNamed(payer.publicKey.toBase58(), 'a live migrate_v1');
    const connection = new Connection(RPC, 'confirmed');
    configurePoolHandlers(RPC);
    const message = buildDerivationMessage({ walletPubkey: payer.publicKey.toBase58(), origin: 'http://localhost:3000', chainTag: 'solana:devnet' });
    const meta = 'live-devnet-migrate-v1';
    await handlePoolRequest({ kind: 'poolDeriveIdentity', meta, signature: Array.from(nacl.sign.detached(new TextEncoder().encode(message), payer.secretKey)) });

    // the v1 note: shielded now, or an earlier one of this identity (P01_LIVE_LEAF)
    let leafIndex: number;
    let encryptedNote: string | undefined;
    if (process.env.P01_LIVE_LEAF) {
      leafIndex = Number(process.env.P01_LIVE_LEAF);
      log('  using the v1 note at leaf', leafIndex, '(P01_LIVE_LEAF)');
    } else {
      const prep = await handlePoolRequest({ kind: 'poolShieldPrepare', meta, token: 'SOL', denomination: DEN }, (st: string) => log('  shield-prepare:', st));
      const fund = await sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: new PublicKey(prep.ephemeralPubkey), lamports: prep.requiredLamports })), [payer], { commitment: 'confirmed' });
      log('  shield funding:', fund, prep.ephemeralPubkey, prep.requiredLamports);
      const shielded = await handlePoolRequest({ kind: 'poolShieldExecute', jobId: prep.jobId, ownerPubkey: payer.publicKey.toBase58(), sweepTo: payer.publicKey.toBase58() }, (st: string) => log('  shield-execute:', st));
      log('  V1 SHIELD LANDED:', shielded.txSig, '| pool', DEN, 'SOL | leaf', shielded.leafIndex);
      leafIndex = shielded.leafIndex as number;
      encryptedNote = shielded.encryptedNote as string | undefined;
      await new Promise((r) => setTimeout(r, 15_000));
    }

    // our relayer in process and the client core
    const relayerLog: string[] = [];
    const svc = createService({
      rpcUrls: [RPC], signer: key(process.env.P01_LIVE_RELAYER_KEY!), era: 0n, firstSlot: Number(process.env.P01_LIVE_FIRST_SLOT ?? 0), epochSlots: 750,
      bufferRentLamports: await connection.getMinimumBalanceForRentExemption(BUFFER_BYTES), altAddress: new PublicKey(process.env.P01_LIVE_ALT!),
      log: (l) => { relayerLog.push(l); log(`  [relayer] ${l}`); },
    });
    const w = loadV2WasmInline();
    const noteId = `${DEN}:${leafIndex}`;
    const wallet = createStyxWallet({
      w, storage: new MemoryStore(), media: [new MemoryMedium('usb')], mirror: svc.mirror,
      relayer: { submitter: async () => svc.submitter, submit: (b) => svc.relayer.submit('wp10', b), migrate: (b) => svc.relayer.migrate('wp10', b) },
      prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(connection, 0n), pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
      v1Notes: () => [{ id: noteId, lamports: BigInt(Math.round(DEN * 1e9)) }],
      v1Prover: {
        async proveToRecipient(_id, recipient, relayerKey) {
          return proofFromWorker(await handlePoolRequest({
            kind: 'poolMigrateV1Prove', meta, token: 'SOL', denomination: DEN, leafIndex,
            encryptedNotes: encryptedNote ? [encryptedNote] : undefined, recipient: recipient.toBase58(), relayerKey: relayerKey.toBase58(),
          }));
        },
      },
    });
    await wallet.create();
    const t0 = Date.now();
    const id = await wallet.migrate(noteId, { residualShown: true });
    log('  MIGRATION SENT:', id, `${Date.now() - t0} ms after the click`);
    // the moved note: found by the next syncs once its epoch completes
    let lamports = 0n;
    for (let i = 0; i < 80 && lamports === 0n; i++) {
      await new Promise((r) => setTimeout(r, 15_000));
      await wallet.sync();
      lamports = wallet.balance().v2.lamports;
    }
    // the vp_migrate_v1 transaction: the relayer key's recent transaction that carries the P1V2MIG event
    let migSig = ''; let migCu: number | null = null;
    for (const it of await connection.getSignaturesForAddress(key(process.env.P01_LIVE_RELAYER_KEY!).publicKey, { limit: 40 }, 'confirmed')) {
      // raw JSON-RPC: our relayer also sends version-1 transactions, which web3.js does not decode
      const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [it.signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 1 }] }) });
      const t = (await res.json() as { result?: { meta?: { logMessages?: string[]; computeUnitsConsumed?: number } } }).result;
      const ev = (t?.meta?.logMessages ?? []).filter((l) => l.startsWith('Program data: ')).map((l) => Buffer.from(l.slice(14).split(' ')[0], 'base64').subarray(0, 7).toString());
      if (ev.includes('P1V2MIG')) { migSig = it.signature; migCu = t?.meta?.computeUnitsConsumed ?? null; break; }
    }
    log('  V2 NOTE AFTER MIGRATE_V1:', lamports.toString(), 'lamports | VP_MIGRATE_V1 LANDED:', migSig, '| CU', migCu, `| ${Date.now() - t0} ms after the click | relayer: ${relayerLog.join(' | ').slice(0, 300)}`);
    expect(lamports).toBe(BigInt(Math.round(DEN * 1e9)));
    svc.stop();
  }, 1_800_000);
});
