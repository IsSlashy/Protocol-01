/**
 * Withdraw the benchmark's own unspent deposit notes, on devnet, so the SOL a
 * deposit run locks comes back to the bench key.
 *
 * ⛔ INERT UNLESS `P01_LIVE_RECOVER=1`, which only scripts/bench/recover.mts
 * sets, after the live gates (key, cluster, devnet genesis hash). Every other
 * suite collects this file and reports it skipped.
 *
 * WHAT IT IS, AND WHAT IT IS NOT
 * ──────────────────────────────
 * A recovery tool driven through the same worker protocol the withdrawal
 * harness uses (liveDevnetUnshieldV4.test.ts): `poolDeriveIdentity`,
 * `poolScan`, `poolUnshieldPrepare`, `poolUnshieldExecute`. It is not a
 * measurement: nothing here is timed, and recover.mts never writes under
 * docs/bench. It never deposits: it only spends notes the identity already
 * owns. It has no balance floor of its own beyond the float check below.
 *
 * THE IDENTITY. The deposit harness (liveDevnetShield.test.ts) and the
 * withdrawal harness derive the pool identity from the same signed message,
 * built and signed exactly as here; their `meta` strings differ, and `meta` is
 * only the worker's map key (setPoolSeed derives from the signature alone), so
 * this reaches the notes both of them left. recover.test.mts pins all of it
 * against both files.
 *
 * THE PAYEE is the withdrawal harness payee ('p01:v4-harness-payee:v1',
 * derived from the bench key, never the wallet), which recover.mts sweeps back
 * to the bench key afterwards.
 *
 * MODES (P01_RECOVER_MODE)
 *   report (default)  scan, then print count, total and the float model per
 *                     note on one RECOVER-REPORT line. Sends nothing.
 *   send              at most P01_RECOVER_MAX notes (default 5). Per note:
 *                     prepare (must route v4) -> fund the deterministic
 *                     ephemeral only for what it lacks (a resumed note finds
 *                     what a crashed run sent) -> execute, the float residue
 *                     swept back to the wallet. Each note writes a 'funded' and
 *                     a 'landed' line to the private journal (sendRecoveryBatch,
 *                     scripts/bench/recover-common.mts).
 *                     Refuses when the wallet holds less than the largest float
 *                     seen + 0.01 SOL.
 *
 * WHAT IT PRINTS. No leaf number and no job id (the job id carries the leaf):
 * a leaf next to a spend signature dates the note. The leaf -> signature
 * journal is written only to P01_RECOVER_JOURNAL, in the private directory.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';

import { buildDerivationMessage } from '../message';
import { assertPayerNotPubliclyNamed } from './publicPayer';
import { configurePoolHandlers, handlePoolRequest } from '../worker/poolHandlers';
import { quoteProofBufferRent } from './stark';
import { E_TX_FEE_BUDGET, MEASURED_PROOF_BYTES, NULLIFIER_RENT } from './subscribeFloat';
import { PREFUND_MAX_EXTRA_STEPS, PREFUND_STEP_LAMPORTS } from './prefundAmount';
import './liveWorkerShim';

/**
 * The rules this harness shares with recover.mts, and that recover.test.mts
 * pins, live in scripts/bench/recover-common.mts. Loaded at run time by URL,
 * not by a static import: a static one would pull the scripts/bench module
 * graph (with its .mts/.ts import extensions) into the web app's tsc program.
 */
interface NoteView { leafIndex: number; spent: boolean; spentChecked?: boolean }
interface JournalEntry {
  stage: 'funded' | 'landed';
  ordinal: number;
  spend_sig: string | null;
  fund_sig: string | null;
  required: number;
  funded: number;
  wallet_before: number | null;
  wallet_after: number | null;
  payee_before: number | null;
  payee_after: number | null;
  leaf: number;
}
interface RecoverCommon {
  HARNESS_PAYEE_TAG: string;
  deriveHarnessKeypair(secret: Uint8Array, tag: string): Keypair;
  floatModel(o: { rent: number; nullifierRent: number; feeBudget: number; step: number; maxExtraSteps: number }): { raw: number; min: number; max: number };
  parseJournal(text: string): { entries: JournalEntry[]; largestRequired: number; landed: Set<number>; funded: Map<number, number> };
  planRecovery(notes: NoteView[], journal: ReturnType<RecoverCommon['parseJournal']>, max: number): Array<{ action: 'unshield'; leafIndex: number; resumed: boolean }>;
  sendRecoveryBatch(d: {
    notes: NoteView[];
    journalText: string;
    max: number;
    modelMax: number;
    wallet: string;
    payee: string;
    getBalance(address: string): Promise<number>;
    prepare(leafIndex: number): Promise<{ version: string; jobId: string; ephemeralPubkey: string; requiredLamports: number }>;
    fund(to: string, lamports: number): Promise<string>;
    execute(jobId: string): Promise<{ txSig: string }>;
    appendJournal(line: string): void;
    log(line: string): void;
  }): Promise<{ landed: number; planned: number }>;
}
async function loadRecoverCommon(): Promise<RecoverCommon> {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../scripts/bench/recover-common.mts');
  return (await import(/* @vite-ignore */ pathToFileURL(file).href)) as RecoverCommon;
}

const ARMED = process.env.P01_LIVE_RECOVER === '1';
const RPC = process.env.P01_LIVE_RPC ?? 'https://api.devnet.solana.com';
const MODE = process.env.P01_RECOVER_MODE ?? 'report';
const MAX = Number(process.env.P01_RECOVER_MAX ?? 5);
const JOURNAL = process.env.P01_RECOVER_JOURNAL;
/** The benchmark deposits only into the 1 SOL pool. */
const DENOMINATION = 1;

function expandHome(p: string): string {
  return p.startsWith('~') ? p.replace(/^~/, homedir()) : p;
}

function loadKeypair(): Keypair {
  const file = process.env.P01_LIVE_KEYPAIR;
  if (!file) throw new Error('P01_LIVE_KEYPAIR is required (recover.mts sets it after its gates).');
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(expandHome(file), 'utf8'))));
  assertPayerNotPubliclyNamed(kp.publicKey.toBase58(), 'a live note recovery');
  return kp;
}

const log = (line: string) => { console.log(line); };

describe.skipIf(process.env.P01_LIVE_RECOVER !== '1')('recover the bench identity\'s unspent deposit notes (devnet)', () => {
  it('scans, and in send mode withdraws at most P01_RECOVER_MAX notes to the harness payee', async () => {
    expect(ARMED).toBe(true);
    expect(['report', 'send']).toContain(MODE);
    const {
      HARNESS_PAYEE_TAG, deriveHarnessKeypair, floatModel, parseJournal, planRecovery, sendRecoveryBatch,
    } = await loadRecoverCommon();
    const wallet = loadKeypair();
    const connection = new Connection(RPC, 'confirmed');
    configurePoolHandlers(RPC);

    // The deposit and withdrawal harnesses' identity: same message, same signing.
    const message = buildDerivationMessage({
      walletPubkey: wallet.publicKey.toBase58(),
      origin: 'http://localhost:3000',
      chainTag: 'solana:devnet',
    });
    const signature = nacl.sign.detached(new TextEncoder().encode(message), wallet.secretKey);
    const meta = 'live-devnet-recover';
    await handlePoolRequest({ kind: 'poolDeriveIdentity', meta, signature: Array.from(signature) });

    const payeeKp = deriveHarnessKeypair(wallet.secretKey, HARNESS_PAYEE_TAG);
    const payee = payeeKp.publicKey;
    expect(payee.equals(wallet.publicKey)).toBe(false);

    const scan = await handlePoolRequest({ kind: 'poolScan', meta, token: 'SOL', denomination: DENOMINATION });
    // The private journal: a note it says landed is not planned again, even when a lagging RPC still reads it unspent.
    const journalText = JOURNAL && existsSync(JOURNAL) ? readFileSync(JOURNAL, 'utf8') : '';
    const journal = parseJournal(journalText);
    const all = (scan.notes ?? []) as NoteView[];
    const recoverable = planRecovery(all, journal, Number.MAX_SAFE_INTEGER);

    const rent = await quoteProofBufferRent(connection, MEASURED_PROOF_BYTES.c7);
    const model = floatModel({
      rent, nullifierRent: NULLIFIER_RENT, feeBudget: E_TX_FEE_BUDGET,
      step: PREFUND_STEP_LAMPORTS, maxExtraSteps: PREFUND_MAX_EXTRA_STEPS,
    });
    const walletLamports = await connection.getBalance(wallet.publicKey, 'confirmed');

    if (MODE === 'report') {
      log(`RECOVER-REPORT ${JSON.stringify({
        count: recoverable.length,
        total_lamports: recoverable.length * DENOMINATION * 1e9,
        wallet_lamports: walletLamports,
        float_model: model,
        notes: recoverable.map((_, i) => ({ ordinal: i + 1, float_min: model.min, float_max: model.max })),
        unchecked: all.filter((n) => !n.spent && n.spentChecked === false).length,
        complete: scan.complete === true,
      })}`);
      return;
    }

    // ------------------------------------------------------------ send
    // The per-note rules (plan, v4, float floor, fund only the shortfall,
    // journal, output without the leaf) are sendRecoveryBatch in
    // recover-common.mts, driven there by recover.test.mts with a mock; here it
    // gets the real worker, balances, transfer and journal file.
    expect(JOURNAL, 'P01_RECOVER_JOURNAL (the private journal) is required in send mode').toBeTruthy();
    expect(Number.isInteger(MAX) && MAX > 0).toBe(true);
    await sendRecoveryBatch({
      notes: all,
      journalText,
      max: MAX,
      modelMax: model.max,
      wallet: wallet.publicKey.toBase58(),
      payee: payee.toBase58(),
      getBalance: (address) => connection.getBalance(new PublicKey(address), 'confirmed'),
      prepare: async (leafIndex) => {
        const prep = await handlePoolRequest({
          kind: 'poolUnshieldPrepare',
          meta,
          token: 'SOL',
          denomination: DENOMINATION,
          leafIndex,
          recipient: payee.toBase58(),
          ownerPubkey: wallet.publicKey.toBase58(),
        });
        expect(prep.version).toBe('v4');
        return prep;
      },
      fund: (to, lamports) => sendAndConfirmTransaction(
        connection,
        new Transaction().add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: new PublicKey(to), lamports })),
        [wallet],
        { commitment: 'confirmed' },
      ),
      execute: (jobId) => handlePoolRequest({
        kind: 'poolUnshieldExecute',
        jobId,
        ownerPubkey: wallet.publicKey.toBase58(),
        sweepTo: wallet.publicKey.toBase58(),
      }),
      appendJournal: (line) => appendFileSync(JOURNAL!, line),
      log,
    });
  }, 45 * 60 * 1000);
});
