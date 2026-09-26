/**
 * Get the benchmark's deposit notes back: every unspent 1 SOL note of the
 * deposit/withdrawal identity is withdrawn to the harness payee, then the payee
 * is swept back to the bench key.
 *
 *   node --import tsx scripts/bench/recover.mts --key <bench key> --cluster devnet --rpc-env P01_BENCH_RPC
 *        [--send] [--batch 5] [--private-dir <dir>] [--public-dir <dir>]
 *
 * Report (the default) reads only: one run of the harness in report mode
 * (count, total, float model), the balances, the payee sweep it would make.
 * --send withdraws in batches of --batch notes, each batch one vitest process
 * spawned the way run.mts spawns a product flow (vitest.mjs resolved from
 * apps/web, --config scripts/bench/flows/vitest.bench.config.mts, cwd apps/web,
 * lib/privacy/pool/liveRecoverNotes.test.ts). Between batches the notes are
 * re-scanned; it stops at 0 unspent or after 3 failed batches in a row (a
 * native crash costs one batch; the next batch resumes the note it left, whose
 * ephemeral is deterministic and is funded only for what it lacks). Then the
 * payee is swept to the key, and the balances and signatures before and after
 * are printed.
 *
 * Gates: the same as run.mts (live.mts checkLiveGates, then the endpoint's
 * genesis hash must be devnet's, checked again on the connection this tool
 * sends on). Idempotent: the chain is the source of truth (spent notes are not
 * planned, a funded ephemeral is not funded again) and the private journal
 * skips a note that already landed.
 *
 * Where things go:
 *   public log     <--public-dir, default D:/Protocol-01-HQ/bench-fix/recover>/recover-<ts>.log.txt
 *                  (publicLine: no api key, no key bytes, no leaf number, no job id)
 *   private dir    <--private-dir, default <os.tmpdir()>/styx-bench-private>/recover-<ts>/:
 *                  journal.jsonl (leaf -> signatures), recover-history-cache.json,
 *                  the unscrubbed (secret-redacted) harness logs. Journals of earlier
 *                  recover-* directories under the same base are carried over.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Connection, Keypair, PublicKey } from '@solana/web3.js';

import { checkLiveGates, assertDevnetEndpoint, redactSecrets } from './live.mts';
import {
  HARNESS_PAYEE_TAG,
  checkGenesis,
  deriveHarnessKeypair,
  expectedReturnLamports,
  floorRefusal,
  loadBenchKey,
  publicLine,
  sol,
  sweep as defaultSweep,
  type SweepFn,
} from './recover-common.mts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const WEB = path.join(ROOT, 'apps/web');
const HARNESS = 'lib/privacy/pool/liveRecoverNotes.test.ts';
export const MAX_FAILED_BATCHES_IN_A_ROW = 3;

export interface RecoverArgs {
  key?: string;
  cluster?: string;
  rpcEnv?: string;
  rpc?: string;
  send: boolean;
  batch: number;
  privateDir?: string;
  publicDir?: string;
}

export function parseRecoverArgs(argv: string[]): RecoverArgs {
  const opt = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
  const batch = Number(opt('batch') ?? 5);
  if (!Number.isInteger(batch) || batch < 1) throw new Error('--batch must be a positive integer.');
  return {
    key: opt('key'), cluster: opt('cluster'), rpcEnv: opt('rpc-env'), rpc: opt('rpc'),
    send: argv.includes('--send'), batch, privateDir: opt('private-dir'), publicDir: opt('public-dir'),
  };
}

export interface HarnessReport {
  count: number;
  total_lamports: number;
  wallet_lamports: number;
  float_model: { raw: number; min: number; max: number };
  notes: Array<{ ordinal: number; float_min: number; float_max: number }>;
  complete: boolean;
}

export interface ParsedHarness {
  report: HarnessReport | null;
  landed: Array<Record<string, unknown>>;
  done: { landed: number; [k: string]: unknown } | null;
}

function tagged<T>(out: string, tag: string): T[] {
  const re = new RegExp(`${tag} (\\{.*\\})\\s*$`, 'gm');
  const got: T[] = [];
  for (const m of out.matchAll(re)) { try { got.push(JSON.parse(m[1]!) as T); } catch { /* a torn line */ } }
  return got;
}

export function parseHarnessOutput(out: string): ParsedHarness {
  return {
    report: tagged<HarnessReport>(out, 'RECOVER-REPORT').at(-1) ?? null,
    landed: tagged<Record<string, unknown>>(out, 'RECOVER-LANDED'),
    done: tagged<{ landed: number }>(out, 'RECOVER-DONE').at(-1) ?? null,
  };
}

export type HarnessMode = 'report' | 'send';
export type RunHarness = (mode: HarnessMode, max: number) => Promise<{ code: number | null; out: string }>;

export interface RecoverDeps {
  connection: Connection;
  wallet: PublicKey;
  payee: Keypair;
  send: boolean;
  batch: number;
  runHarness: RunHarness;
  log: (line: string) => void;
  secrets: string[];
  sweep?: SweepFn;
  privatePaths?: string[];
}

export interface RecoverResult {
  unspent: number;
  landed: number;
  failedBatches: number;
  stoppedAfterFailures: boolean;
  sent: boolean;
  spendSignatures: string[];
  sweepSignature: string | null;
}

export async function runRecover(d: RecoverDeps): Promise<RecoverResult> {
  const say = (s: string) => d.log(publicLine(s, d.secrets, { privatePaths: d.privatePaths }));
  await checkGenesis(d.connection);
  const sweepFn = d.sweep ?? defaultSweep;

  const scan = async (): Promise<HarnessReport> => {
    const r = await d.runHarness('report', 0);
    for (const l of r.out.split(/\r?\n/)) if (l.trim()) say(`  | ${l}`);
    const p = parseHarnessOutput(r.out);
    if (r.code !== 0 || !p.report) throw new Error(`the report scan failed (exit ${r.code}); nothing was sent after it.`);
    return p.report;
  };

  const walletBefore = await d.connection.getBalance(d.wallet, 'confirmed');
  const payeeBefore = await d.connection.getBalance(d.payee.publicKey, 'confirmed');
  say(`bench key ${d.wallet.toBase58()}: ${sol(walletBefore)} SOL`);
  say(`payee     ${d.payee.publicKey.toBase58()}: ${sol(payeeBefore)} SOL`);

  const initial = await scan();
  say(`${initial.count} unspent note(s) of the deposit/withdrawal identity, ${sol(initial.total_lamports)} SOL${initial.complete ? '' : ' (scan incomplete: older notes may be missing)'}`);
  say(`float model per note (lamports): raw ${initial.float_model.raw}, funded ${initial.float_model.min}..${initial.float_model.max}`);
  say(`expected return after the payee sweep: ${sol(expectedReturnLamports(initial.count))} SOL (0.995 per note minus ${sol(1_015_020)} key cost per withdrawal, minus the sweep fee)`);
  const refusal = floorRefusal(walletBefore, initial.float_model.max);
  if (refusal) say(`float floor: ${refusal}`);

  const result: RecoverResult = { unspent: initial.count, landed: 0, failedBatches: 0, stoppedAfterFailures: false, sent: false, spendSignatures: [], sweepSignature: null };

  if (!d.send) {
    const plan = await sweepFn(d.connection, d.payee, d.wallet, { send: false });
    say(`report only. With --send: withdraw ${initial.count} note(s) in batches of ${d.batch}, then sweep the payee (now ${sol(plan.balance)} SOL) to the bench key.`);
    return result;
  }

  if (refusal) throw new Error(`--send refused: ${refusal}`);

  let unspent = initial.count;
  let inARow = 0;
  // A bound on the loop that cannot be reached by a working run: one batch per
  // `batch` notes, plus every failure the stop rule allows between successes.
  const maxBatches = Math.ceil(initial.count / d.batch) * (MAX_FAILED_BATCHES_IN_A_ROW + 1) + MAX_FAILED_BATCHES_IN_A_ROW;
  for (let b = 1; unspent > 0 && b <= maxBatches; b++) {
    const bal = await d.connection.getBalance(d.wallet, 'confirmed');
    const r2 = floorRefusal(bal, initial.float_model.max);
    if (r2) { say(`batch ${b}: ${r2}`); break; }
    say(`batch ${b}: up to ${Math.min(d.batch, unspent)} note(s)`);
    result.sent = true;
    const r = await d.runHarness('send', d.batch);
    for (const l of r.out.split(/\r?\n/)) if (l.trim()) say(`  | ${l}`);
    const p = parseHarnessOutput(r.out);
    result.landed += p.landed.length;
    for (const e of p.landed) if (typeof e.spend_sig === 'string') result.spendSignatures.push(e.spend_sig);
    if (r.code === 0) {
      inARow = 0;
    } else {
      inARow++;
      result.failedBatches++;
      say(`batch ${b} failed (exit ${r.code === null ? 'null' : `${r.code} / 0x${(r.code >>> 0).toString(16).toUpperCase()}`}), ${inARow} in a row; ${p.landed.length} note(s) landed in it.`);
      if (inARow >= MAX_FAILED_BATCHES_IN_A_ROW) { result.stoppedAfterFailures = true; say(`${MAX_FAILED_BATCHES_IN_A_ROW} failed batches in a row: stopping.`); }
    }
    const again = await scan();
    unspent = again.count;
    result.unspent = unspent;
    say(`re-scan: ${unspent} unspent note(s) left`);
    if (result.stoppedAfterFailures) break;
  }

  const sw = await sweepFn(d.connection, d.payee, d.wallet, { send: true });
  result.sweepSignature = sw.signature;
  const walletAfter = await d.connection.getBalance(d.wallet, 'confirmed');
  const payeeAfter = await d.connection.getBalance(d.payee.publicKey, 'confirmed');
  say(`payee sweep: ${sol(sw.amount)} SOL${sw.signature ? `, sig ${sw.signature}` : ' (nothing to sweep)'}`);
  say(`withdrawal signatures: ${result.spendSignatures.join(' ') || '(none)'}`);
  say(`bench key ${sol(walletBefore)} -> ${sol(walletAfter)} SOL; payee ${sol(payeeBefore)} -> ${sol(payeeAfter)} SOL; ${unspent} unspent note(s) left, ${result.failedBatches} failed batch(es)`);
  return result;
}

// ------------------------------------------------------------------ CLI

function spawnHarness(o: { env: NodeJS.ProcessEnv; rawLog: string; secrets: string[] }): Promise<{ code: number | null; out: string }> {
  const require = createRequire(path.join(WEB, 'package.json'));
  const vitestCli = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  const config = path.join(HERE, 'flows/vitest.bench.config.mts');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [vitestCli, 'run', '--config', config, HARNESS], { cwd: WEB, env: o.env, windowsHide: true });
    let out = '';
    const onData = (b: Buffer) => { out += b.toString('utf8'); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', (code) => {
      // Private copy: secrets removed, leaf numbers kept (it is the debugging record).
      appendFileSync(o.rawLog, redactSecrets(out, o.secrets));
      resolve({ code, out });
    });
  });
}

/** Earlier recover-* journals under the same base, carried into this run's journal so a resumed run skips what landed. */
function carryJournals(base: string, into: string): number {
  let lines = 0;
  if (!existsSync(base)) return 0;
  for (const d of readdirSync(base)) {
    const j = path.join(base, d, 'journal.jsonl');
    if (!d.startsWith('recover-') || path.join(base, d) === path.dirname(into) || !existsSync(j)) continue;
    const text = readFileSync(j, 'utf8');
    for (const l of text.split(/\r?\n/)) if (l.trim()) { appendFileSync(into, `${l}\n`); lines++; }
  }
  return lines;
}

async function main() {
  const a = parseRecoverArgs(process.argv.slice(2));
  const g = checkLiveGates({ cluster: a.cluster, key: a.key, rpcEnv: a.rpcEnv, rpc: a.rpc }, ROOT, false);
  if (g.errors.length || !g.ctx) {
    console.error(`REFUSED:\n${g.errors.map((e) => `  - ${e}`).join('\n')}`);
    process.exit(2);
  }
  const ctx = g.ctx;
  await assertDevnetEndpoint(ctx.rpcUrl);
  const secrets = [ctx.rpcUrl];

  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const privateBase = path.resolve(a.privateDir ?? path.join(os.tmpdir(), 'styx-bench-private'));
  const priv = path.join(privateBase, `recover-${ts}`);
  mkdirSync(priv, { recursive: true });
  const journal = path.join(priv, 'journal.jsonl');
  writeFileSync(journal, '');
  const carried = carryJournals(privateBase, journal);
  const publicDir = path.resolve(a.publicDir ?? path.resolve(ROOT, '../Protocol-01-HQ/bench-fix/recover'));
  mkdirSync(publicDir, { recursive: true });
  const publicLog = path.join(publicDir, `recover-${ts}${a.send ? '-send' : '-report'}.log.txt`);
  const rawLog = path.join(priv, 'harness.log.txt');

  const log = (line: string) => { console.log(line); appendFileSync(publicLog, `${line}\n`); };

  const wallet = loadBenchKey(ctx.keyPath);
  const payee = deriveHarnessKeypair(wallet.secretKey, HARNESS_PAYEE_TAG);

  log(`recover.mts ${a.send ? '--send' : 'report'} ${ts}; rpc host ${ctx.rpcHost}; key ${ctx.keyFingerprint}; journal lines carried over: ${carried}`);

  const runHarness: RunHarness = (mode, max) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NO_COLOR: '1', FORCE_COLOR: '0',
      P01_LIVE_RECOVER: '1',
      P01_LIVE_KEYPAIR: ctx.keyPath,
      P01_LIVE_RPC: ctx.rpcUrl,
      P01_LIVE_HISTORY_CACHE: path.join(priv, 'recover-history-cache.json'),
      P01_RECOVER_MODE: mode,
      P01_RECOVER_MAX: String(max),
      P01_RECOVER_JOURNAL: journal,
    };
    // Only the recovery harness is armed: every other live flag is removed.
    for (const k of ['P01_LIVE_DEVNET', 'P01_LIVE_BUY', 'P01_LIVE_RELAYED', 'P01_LIVE_RELAY', 'P01_LIVE_LEAF', 'P01_LIVE_ACK_PUBLIC_PAYER', 'P01_LIVE_TIMESTAMPS', 'P01_LIVE_RECORD']) delete env[k];
    return spawnHarness({ env, rawLog, secrets });
  };

  const res = await runRecover({
    connection: new Connection(ctx.rpcUrl, 'confirmed'), wallet: wallet.publicKey, payee, send: a.send, batch: a.batch,
    runHarness, log, secrets, privatePaths: [privateBase],
  });
  log(`done: ${JSON.stringify({ unspent: res.unspent, landed: res.landed, failed_batches: res.failedBatches, stopped_after_failures: res.stoppedAfterFailures })}`);
  log(`public log ${path.basename(publicLog)}; private journal and raw harness log in the private directory`);
  process.exit(res.unspent === 0 || !a.send ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(`recover.mts failed: ${publicLine(String((e as Error)?.message ?? e))}`);
    process.exit(1);
  });
}
