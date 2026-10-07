/**
 * What the two recovery tools share (recover.mts for deposit notes,
 * recover-subscription.mts for subscription vaults), and the pure rules both
 * are tested on (recover.test.mts, recover-subscription.test.mts).
 *
 * The harness addresses. The live harnesses do not burn a fresh key per run:
 * they derive the payee and the retailer from the bench key, so the devnet SOL
 * a run leaves there can be found again and swept back:
 *
 *   seed = sha256(secretKey[0..32] || utf8(tag)),  Keypair.fromSeed(seed)
 *
 *   'p01:v4-harness-payee:v1'       liveDevnetUnshieldV4.test.ts (the withdrawal payee)
 *   'p01:v4-subscribe-retailer:v1'  liveDevnetSubscribeV4.test.ts (the vault retailer)
 *
 * Both tests re-read those lines from the harness sources, so a harness change
 * fails here before a recovery sweeps the wrong address.
 *
 * Output. Everything these tools print goes through `publicLine`: the RPC URL
 * and its api key are removed (live.mts redactSecrets), then flows/scrub.mts
 * (leaf numbers, private paths), then the rules below for what those two do not
 * cover: a job id carries the note's leaf (`unshield-v4:<pool>:<leaf>`), and a
 * 64-number array is secret key bytes. A leaf number never appears in a public
 * line; the leaf -> signature journal stays in the private directory.
 */
import { readFileSync } from 'node:fs';
import os from 'node:os';

import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
  type Connection,
} from '@solana/web3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';

import { DEVNET_GENESIS_HASH, redactSecrets } from './live.mts';
import { scrubLiveLog } from './flows/scrub.mts';
import { assertNoSweepBack } from './noSweepBack.mts';

export const HARNESS_PAYEE_TAG = 'p01:v4-harness-payee:v1';
export const SUBSCRIBE_RETAILER_TAG = 'p01:v4-subscribe-retailer:v1';
/** The throwaway key of the test fixtures (fixtures/recover/): seeded from this public text, it holds nothing. */
export const FIXTURE_BENCH_SEED_TEXT = 'styx bench-fix recover fixture key, holds nothing on any cluster';

/** A one-signature system transfer on devnet. */
export const SWEEP_FEE_LAMPORTS = 5_000;
/** Margin kept above the largest withdrawal float before a note is funded. */
export const FLOOR_MARGIN_LAMPORTS = 10_000_000;
/** What the payee receives per 1 SOL note (the pool keeps 0.5 %), measured on the published withdrawal run. */
export const PAYEE_PER_NOTE_LAMPORTS = 995_000_000;
/** What one withdrawal costs the funding key net of the float coming back (measured, docs/bench withdrawal run). */
export const KEY_COST_PER_WITHDRAWAL_LAMPORTS = 1_015_020;

export function deriveHarnessKeypair(secret: Uint8Array, tag: string): Keypair {
  if (secret.length < 32) throw new Error('deriveHarnessKeypair: a secret key of at least 32 bytes is needed');
  return Keypair.fromSeed(sha256(concatBytes(secret.slice(0, 32), utf8ToBytes(tag))));
}

/**
 * The bench key from its JSON file (a 64-number array), for the tools' main().
 * Keypair.fromSecretKey (@solana/web3.js 1.98) keeps a REFERENCE to the array
 * it is given, not a copy: zeroing that array afterwards would leave the
 * Keypair with a zeroed secret (a wrong derived payee/retailer, a signer that
 * cannot sign). So the Keypair gets its own copy and only the parsed buffer is
 * wiped.
 */
export function loadBenchKey(file: string): Keypair {
  const parsed = Uint8Array.from(JSON.parse(readFileSync(file, 'utf8')) as number[]);
  try {
    return Keypair.fromSecretKey(Uint8Array.from(parsed));
  } finally {
    parsed.fill(0);
  }
}

export function sweepAmount(balance: number, fee = SWEEP_FEE_LAMPORTS): number {
  return balance > fee ? balance - fee : 0;
}

export interface SweepResult {
  from: string;
  to: string;
  balance: number;
  amount: number;
  signature: string | null;
}

export type SweepFn = (connection: Connection, from: Keypair, to: PublicKey, o: { send: boolean }) => Promise<SweepResult>;

/**
 * Move everything but the fee from `from` to `to`, `from` paying. Report mode
 * reads one balance and sends nothing.
 */
export const sweep: SweepFn = async (connection, from, to, o) => {
  // WP10d point 54: never back to our keys (an exit or payee swept to the bench joins them on chain); refused before any read
  if (o.send) assertNoSweepBack(to.toBase58(), `the sweep of ${from.publicKey.toBase58()}`);
  const balance = await connection.getBalance(from.publicKey, 'confirmed');
  const amount = sweepAmount(balance);
  const base = { from: from.publicKey.toBase58(), to: to.toBase58(), balance, amount };
  if (!o.send || amount === 0) return { ...base, signature: null };
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports: amount }));
  tx.feePayer = from.publicKey;
  const signature = await sendAndConfirmTransaction(connection, tx, [from], { commitment: 'confirmed' });
  return { ...base, signature };
};

/** Refuse any endpoint that is not devnet, through the connection the tool will send on. */
export async function checkGenesis(connection: Pick<Connection, 'getGenesisHash'>): Promise<void> {
  const g = await connection.getGenesisHash();
  if (g !== DEVNET_GENESIS_HASH) {
    throw new Error(`the RPC endpoint's genesis hash is not devnet's (got ${String(g).slice(0, 8)}...). Refusing.`);
  }
}

const B58 = '[1-9A-HJ-NP-Za-km-z]';
/**
 * The public copy of a line: secrets, then flows/scrub.mts, then job ids with a
 * leaf, `leaf index N`, a `"leaf": N` field, and any 64-number array.
 */
export function publicLine(text: string, secrets: string[] = [], o: { privatePaths?: string[]; homeDir?: string } = {}): string {
  let out = scrubLiveLog(redactSecrets(text, secrets), { privatePaths: o.privatePaths, homeDir: o.homeDir ?? os.homedir() });
  out = out.replace(new RegExp(`\\b((?:un)?shield|subscribe)(-v\\d+)?:${B58}{32,44}:\\d+`, 'g'), '$1$2:<job>');
  out = out.replace(/\bleaf(\s*index\s*[:#=]?\s*)\d+/gi, 'leaf index <omitted>');
  out = out.replace(/("leaf"\s*:\s*)-?\d+/g, '$1"<omitted>"');
  out = out.replace(/\[\s*\d{1,3}(?:\s*,\s*\d{1,3}){31,}\s*\]/g, '[<key bytes redacted>]');
  return out;
}

// ------------------------------------------------------------------ deposit notes

export interface ScanNote {
  leafIndex: number;
  spent: boolean;
  spentChecked?: boolean;
}

/** Unspent AND checked against the chain: a note whose nullifier was not read is never planned. */
export function recoverableNotes<T extends ScanNote>(notes: T[]): T[] {
  return notes.filter((n) => !n.spent && n.spentChecked !== false);
}

export interface JournalEntry {
  /** 'funded' is written after the ephemeral was funded (or found funded); 'landed' after the withdrawal landed. */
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
  /** PRIVATE. Never printed, never written outside the private journal. */
  leaf: number;
}

export interface Journal {
  entries: JournalEntry[];
  landed: Set<number>;
  /** leaf -> total lamports this tool sent to that note's ephemeral. */
  funded: Map<number, number>;
  largestRequired: number;
  /** Lines that did not parse (a crash mid-write): ignored. */
  torn: number;
}

export function parseJournal(text: string): Journal {
  const entries: JournalEntry[] = [];
  let torn = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as JournalEntry;
      if (typeof e.leaf !== 'number' || (e.stage !== 'funded' && e.stage !== 'landed')) { torn++; continue; }
      entries.push(e);
    } catch {
      torn++;
    }
  }
  const landed = new Set<number>();
  const funded = new Map<number, number>();
  let largestRequired = 0;
  for (const e of entries) {
    if (e.stage === 'landed' && e.spend_sig) landed.add(e.leaf);
    if (e.stage === 'funded') funded.set(e.leaf, (funded.get(e.leaf) ?? 0) + (e.funded ?? 0));
    if (typeof e.required === 'number') largestRequired = Math.max(largestRequired, e.required);
  }
  return { entries, landed, funded, largestRequired, torn };
}

export interface PlannedSpend {
  action: 'unshield';
  leafIndex: number;
  /** An earlier run funded this note's ephemeral and did not land it. */
  resumed: boolean;
}

/**
 * The next notes to withdraw: recoverable, not already landed per the journal
 * (an RPC can still call a just-spent note unspent), at most `max`. There is
 * no other action: this tool never deposits.
 */
export function planRecovery(notes: ScanNote[], journal: Journal, max: number): PlannedSpend[] {
  if (!(max > 0)) return [];
  return recoverableNotes(notes)
    .filter((n) => !journal.landed.has(n.leafIndex))
    .slice(0, max)
    .map((n) => ({ action: 'unshield' as const, leafIndex: n.leafIndex, resumed: journal.funded.has(n.leafIndex) }));
}

/**
 * What to send to the note's ephemeral: only what it lacks. The ephemeral is
 * deterministic in (seed, pool, leaf), so a resumed note finds what the crashed
 * run sent and is not funded twice.
 */
export function fundShortfall(required: number, ephemeralBalance: number): number {
  return Math.max(0, required - ephemeralBalance);
}

/** The withdrawal float the product will ask for: rent of the C7 buffer + nullifier rent + fee budget, jittered up. */
export function floatModel(o: { rent: number; nullifierRent: number; feeBudget: number; step: number; maxExtraSteps: number }): { raw: number; min: number; max: number } {
  const raw = o.rent + o.nullifierRent + o.feeBudget;
  const min = Math.ceil(raw / o.step) * o.step;
  return { raw, min, max: min + o.maxExtraSteps * o.step };
}

/** null when the wallet may fund a note; otherwise the refusal. */
export function floorRefusal(walletLamports: number, largestFloat: number): string | null {
  const floor = largestFloat + FLOOR_MARGIN_LAMPORTS;
  if (walletLamports >= floor) return null;
  return `the funding key holds ${walletLamports} lamports, below the largest withdrawal float (${largestFloat}) + 0.01 SOL = ${floor}. Refusing to fund a note.`;
}

/** The journal line minus its leaf, for public logs. */
export function publicJournalFields(e: JournalEntry): Omit<JournalEntry, 'leaf'> {
  const { leaf: _leaf, ...rest } = e;
  return rest;
}

/** What `count` recovered notes bring back to the key after the payee sweep. */
export function expectedReturnLamports(count: number): number {
  if (count <= 0) return 0;
  return count * (PAYEE_PER_NOTE_LAMPORTS - KEY_COST_PER_WITHDRAWAL_LAMPORTS) - SWEEP_FEE_LAMPORTS;
}

export const sol = (lamports: number | bigint) => (Number(lamports) / 1e9).toFixed(9);

// ------------------------------------------------------------ the harness send loop

/** What poolUnshieldPrepare returns that the loop reads. */
export interface UnshieldPrep {
  version: string;
  jobId: string;
  ephemeralPubkey: string;
  requiredLamports: number;
}

/**
 * The send mode of liveRecoverNotes.test.ts, with the chain and the worker
 * behind callbacks so recover.test.mts can drive it with a mock. Addresses are
 * base58 strings: the harness (vitest) and this module (tsx) may each load
 * their own build of @solana/web3.js.
 */
export interface SendBatchDeps {
  /** The scan's notes (poolScan SOL / 1). */
  notes: ScanNote[];
  /** The private journal's text (P01_RECOVER_JOURNAL); '' when there is none yet. */
  journalText: string;
  /** At most this many notes in this batch (P01_RECOVER_MAX). */
  max: number;
  /** floatModel(...).max for the live rent quote. */
  modelMax: number;
  wallet: string;
  payee: string;
  getBalance(address: string): Promise<number>;
  prepare(leafIndex: number): Promise<UnshieldPrep>;
  /** A confirmed transfer from the wallet; returns its signature. */
  fund(to: string, lamports: number): Promise<string>;
  execute(jobId: string): Promise<{ txSig: string }>;
  /** Appends one line (with its newline) to the private journal. */
  appendJournal(line: string): void;
  /** Stdout of the harness: no leaf, no job id. */
  log(line: string): void;
}

/**
 * Per note: prepare (must route v4) -> the float floor -> fund the
 * deterministic ephemeral only for what it lacks (a resumed note finds what a
 * crashed run sent) -> a 'funded' journal line -> execute -> a 'landed'
 * journal line and a RECOVER-LANDED stdout line without the leaf. Notes the
 * journal says landed are not planned, whatever the scan says. Throws on the
 * earliest refusal or failure; recover.mts counts that as one failed batch and
 * the next batch resumes.
 */
export async function sendRecoveryBatch(d: SendBatchDeps): Promise<{ landed: number; planned: number }> {
  if (!Number.isInteger(d.max) || d.max < 1) throw new Error('sendRecoveryBatch: max must be a positive integer');
  const journal = parseJournal(d.journalText);
  const plan = planRecovery(d.notes, journal, d.max);
  let largestFloat = Math.max(d.modelMax, journal.largestRequired);
  const upfront = floorRefusal(await d.getBalance(d.wallet), largestFloat);
  if (upfront) throw new Error(upfront);

  let ordinal = journal.entries.filter((e) => e.stage === 'landed').length;
  let landed = 0;
  for (const item of plan) {
    ordinal += 1;
    const walletBefore = await d.getBalance(d.wallet);
    const payeeBefore = await d.getBalance(d.payee);

    const prep = await d.prepare(item.leafIndex);
    if (prep.version !== 'v4') throw new Error(`note ${ordinal}: the withdrawal routed ${String(prep.version)}, not v4. Refusing to fund it.`);

    largestFloat = Math.max(largestFloat, prep.requiredLamports);
    const refusal = floorRefusal(walletBefore, largestFloat);
    if (refusal) throw new Error(refusal);

    // The ephemeral is deterministic in (seed, pool, note): fund only what it lacks.
    const ephBalance = await d.getBalance(prep.ephemeralPubkey);
    const need = fundShortfall(prep.requiredLamports, ephBalance);
    const fundSig = need > 0 ? await d.fund(prep.ephemeralPubkey, need) : null;
    const fundedEntry: JournalEntry = {
      stage: 'funded', ordinal, spend_sig: null, fund_sig: fundSig, required: prep.requiredLamports, funded: need,
      wallet_before: walletBefore, wallet_after: null, payee_before: payeeBefore, payee_after: null, leaf: item.leafIndex,
    };
    d.appendJournal(`${JSON.stringify(fundedEntry)}\n`);
    d.log(`note ${ordinal}: float ${prep.requiredLamports}, ephemeral held ${ephBalance}, funded ${need}${fundSig ? ` (${fundSig})` : ''}${item.resumed ? ', resumed' : ''}`);

    const done = await d.execute(prep.jobId);
    const walletAfter = await d.getBalance(d.wallet);
    const payeeAfter = await d.getBalance(d.payee);
    const entry: JournalEntry = {
      stage: 'landed', ordinal, spend_sig: done.txSig, fund_sig: fundSig, required: prep.requiredLamports, funded: need,
      wallet_before: walletBefore, wallet_after: walletAfter, payee_before: payeeBefore, payee_after: payeeAfter, leaf: item.leafIndex,
    };
    d.appendJournal(`${JSON.stringify(entry)}\n`);
    d.log(`RECOVER-LANDED ${JSON.stringify(publicJournalFields(entry))}`);
    landed += 1;
  }
  d.log(`RECOVER-DONE ${JSON.stringify({ landed, planned: plan.length })}`);
  return { landed, planned: plan.length };
}
