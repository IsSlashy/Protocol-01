/**
 * Get the benchmark's subscription vaults back. Each subscription sample opens
 * a vault that pays the harness retailer (derived from the bench key,
 * 'p01:v4-subscribe-retailer:v1', liveDevnetSubscribeV4.test.ts); once a vault
 * is used up, one permissionless claim_period, paid by the bench key, pays the
 * rest to the retailer and closes the vault; then the retailer is swept back
 * to the bench key.
 *
 *   node --import tsx scripts/bench/recover-subscription.mts --key <bench key> --cluster devnet --rpc-env P01_BENCH_RPC
 *        [--send] [--public-dir <dir>]
 *
 * Report (the default) reads only: the retailer's vaults (public keys only),
 * each one's used-up slot and, below it, the slots left and an ETA at 0.166 s
 * per slot, and the sweep it would make. --send claims every used-up vault and
 * sweeps. A vault still running is left alone (the claim would pay only part
 * and keep it open); a paused one is skipped (claim_period refuses a paused
 * vault); a vault whose retailer is not the derived one is never claimed.
 * Idempotent: a closed vault is no longer listed, a claimed retailer is swept
 * once and then holds nothing.
 *
 *   usedUpSlot = start_slot + (total_deposited / rate) x interval_slots + total_paused_slots
 *
 * Gates: the same as run.mts (live.mts checkLiveGates, assertDevnetEndpoint),
 * and the genesis hash again on the connection this tool uses.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import bs58 from 'bs58';
import { Connection, Keypair, PublicKey, type Signer } from '@solana/web3.js';

import {
  decodeSubscriptionVault,
  listVaultsForRetailer,
  SUBSCRIPTION_VAULT_DISCRIMINATOR,
  SUBSCRIPTION_VAULT_RETAILER_OFFSET,
  ZK_SHIELDED_PROGRAM_ID,
  type SubscriptionVaultAccount,
} from '../../packages/merchant-sdk/src/vaults.ts';
import { claimPeriod } from '../../packages/merchant-sdk/src/claim-send.ts';
import { checkLiveGates, assertDevnetEndpoint } from './live.mts';
import {
  SUBSCRIBE_RETAILER_TAG,
  checkGenesis,
  deriveHarnessKeypair,
  loadBenchKey,
  publicLine,
  sol,
  sweep as defaultSweep,
  type SweepFn,
} from './recover-common.mts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

/** Devnet slot time used for the ETA only. */
export const SLOT_SECONDS = 0.166;

type PeriodFields = Pick<SubscriptionVaultAccount, 'startSlot' | 'totalDeposited' | 'rate' | 'intervalSlots' | 'totalPausedSlots'>;

export function usedUpSlot(v: PeriodFields): bigint {
  if (v.rate === 0n) return v.startSlot + v.totalPausedSlots;
  return v.startSlot + (v.totalDeposited / v.rate) * v.intervalSlots + v.totalPausedSlots;
}

export interface VaultDecision {
  action: 'claim' | 'wait' | 'skip';
  reason: string;
  usedUp: bigint;
  slotsLeft: bigint;
  etaSeconds: number;
}

export function vaultAction(v: SubscriptionVaultAccount, slot: bigint, retailer?: PublicKey): VaultDecision {
  const usedUp = usedUpSlot(v);
  const left = usedUp > slot ? usedUp - slot : 0n;
  const base = { usedUp, slotsLeft: left, etaSeconds: Number(left) * SLOT_SECONDS };
  if (retailer && !v.retailer.equals(retailer)) return { ...base, action: 'skip', reason: 'its retailer is not the derived harness retailer' };
  if (!v.isActive) return { ...base, action: 'skip', reason: 'inactive' };
  if (v.isPaused) return { ...base, action: 'skip', reason: 'paused: claim_period refuses a paused vault; the subscriber must resume it' };
  if (slot >= usedUp) return { ...base, action: 'claim', reason: 'used up: the claim pays the rest and closes the vault' };
  return { ...base, action: 'wait', reason: 'still running' };
}

export type ListVaultsFn = (connection: Connection, retailer: PublicKey) => Promise<SubscriptionVaultAccount[]>;
export type ClaimFn = (
  connection: Connection, vault: PublicKey, retailer: PublicKey,
  opts: { payer: Signer; closeExhausted: boolean },
) => Promise<{ signature: string; amountClaimed: bigint; rentReleasedLamports: bigint; closesVault: boolean }>;

/** listVaultsForRetailer (inactive ones too), falling back to the same getProgramAccounts query done here. */
export const listRetailerVaults: ListVaultsFn = async (connection, retailer) => {
  try {
    return await listVaultsForRetailer(connection, retailer, { includeInactive: true });
  } catch {
    const accounts = await connection.getProgramAccounts(ZK_SHIELDED_PROGRAM_ID, {
      commitment: 'confirmed',
      filters: [
        { memcmp: { offset: 0, bytes: bs58.encode(SUBSCRIPTION_VAULT_DISCRIMINATOR) } },
        { memcmp: { offset: SUBSCRIPTION_VAULT_RETAILER_OFFSET, bytes: retailer.toBase58() } },
      ],
    });
    const out: SubscriptionVaultAccount[] = [];
    for (const a of accounts) {
      try { out.push(decodeSubscriptionVault(a.account.data, a.pubkey)); } catch { /* not a vault */ }
    }
    return out.sort((x, y) => Number(x.startSlot - y.startSlot));
  }
};

const sdkClaim: ClaimFn = (connection, vault, retailer, opts) =>
  claimPeriod(connection, vault, retailer, { payer: opts.payer, closeExhausted: opts.closeExhausted, commitment: 'confirmed' });

export interface RecoverSubscriptionDeps {
  connection: Connection;
  benchKey: Keypair;
  send: boolean;
  log: (line: string) => void;
  listVaults?: ListVaultsFn;
  claim?: ClaimFn;
  sweepFn?: SweepFn;
  secrets?: string[];
}

export interface RecoverSubscriptionResult {
  retailer: string;
  vaults: Array<{ vault: string; action: VaultDecision['action']; reason: string; used_up_slot: string; slots_left: string }>;
  claims: Array<{ vault: string; signature: string; amount_claimed: string; rent_released: string }>;
  claimErrors: Array<{ vault: string; error: string }>;
  sweepSignature: string | null;
}

export async function recoverSubscription(d: RecoverSubscriptionDeps): Promise<RecoverSubscriptionResult> {
  const say = (s: string) => d.log(publicLine(s, d.secrets ?? []));
  await checkGenesis(d.connection);
  const retailerKp = deriveHarnessKeypair(d.benchKey.secretKey, SUBSCRIBE_RETAILER_TAG);
  const retailer = retailerKp.publicKey;
  const listVaults = d.listVaults ?? listRetailerVaults;
  const claim = d.claim ?? sdkClaim;
  const sweepFn = d.sweepFn ?? defaultSweep;

  say(`bench key ${d.benchKey.publicKey.toBase58()}; retailer ${retailer.toBase58()} (derived, ${SUBSCRIBE_RETAILER_TAG})`);
  const vaults = await listVaults(d.connection, retailer);
  const slot = BigInt(await d.connection.getSlot('confirmed'));
  say(`${vaults.length} vault(s) pay this retailer; current slot ${slot}`);

  const res: RecoverSubscriptionResult = { retailer: retailer.toBase58(), vaults: [], claims: [], claimErrors: [], sweepSignature: null };
  for (const v of vaults) {
    const dec = vaultAction(v, slot, retailer);
    res.vaults.push({ vault: v.pda.toBase58(), action: dec.action, reason: dec.reason, used_up_slot: dec.usedUp.toString(), slots_left: dec.slotsLeft.toString() });
    const head = `vault ${v.pda.toBase58()}: deposited ${sol(v.totalDeposited)} SOL, ${v.claimedPeriods}/${v.rate === 0n ? 0n : v.totalDeposited / v.rate} periods claimed, used up at slot ${dec.usedUp}`;
    if (dec.action === 'wait') {
      say(`${head}: ${dec.slotsLeft} slot(s) left, ETA ${Math.ceil(dec.etaSeconds)} s (${(dec.etaSeconds / 60).toFixed(1)} min at ${SLOT_SECONDS} s/slot)`);
      continue;
    }
    if (dec.action === 'skip') { say(`${head}: skipped (${dec.reason})`); continue; }
    if (!d.send) { say(`${head}: would claim (${dec.reason})`); continue; }
    try {
      const c = await claim(d.connection, v.pda, retailer, { payer: d.benchKey, closeExhausted: true });
      res.claims.push({ vault: v.pda.toBase58(), signature: c.signature, amount_claimed: c.amountClaimed.toString(), rent_released: c.rentReleasedLamports.toString() });
      say(`${head}: claimed ${sol(c.amountClaimed)} SOL + ${sol(c.rentReleasedLamports)} SOL rent${c.closesVault ? ', vault closed' : ''}, sig ${c.signature}`);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e).slice(0, 300);
      res.claimErrors.push({ vault: v.pda.toBase58(), error: msg });
      say(`${head}: claim FAILED: ${msg}`);
    }
  }

  const benchBefore = await d.connection.getBalance(d.benchKey.publicKey, 'confirmed');
  const sw = await sweepFn(d.connection, retailerKp, d.benchKey.publicKey, { send: d.send });
  res.sweepSignature = sw.signature;
  if (!d.send) {
    say(`report only. Retailer holds ${sol(sw.balance)} SOL; with --send: ${res.vaults.filter((v) => v.action === 'claim').length} claim(s), then a sweep of the retailer to the bench key.`);
  } else {
    const benchAfter = await d.connection.getBalance(d.benchKey.publicKey, 'confirmed');
    say(`retailer sweep: ${sol(sw.amount)} SOL${sw.signature ? `, sig ${sw.signature}` : ' (nothing to sweep)'}`);
    say(`bench key ${sol(benchBefore)} -> ${sol(benchAfter)} SOL; ${res.claims.length} claim(s), ${res.claimErrors.length} failed, ${res.vaults.filter((v) => v.action === 'wait').length} still running`);
  }
  return res;
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
  const send = argv.includes('--send');
  const g = checkLiveGates({ cluster: opt('cluster'), key: opt('key'), rpcEnv: opt('rpc-env'), rpc: opt('rpc') }, ROOT, false);
  if (g.errors.length || !g.ctx) {
    console.error(`REFUSED:\n${g.errors.map((e) => `  - ${e}`).join('\n')}`);
    process.exit(2);
  }
  const ctx = g.ctx;
  await assertDevnetEndpoint(ctx.rpcUrl);
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const publicDir = path.resolve(opt('public-dir') ?? path.resolve(ROOT, '../Protocol-01-HQ/bench-fix/recover'));
  mkdirSync(publicDir, { recursive: true });
  const publicLog = path.join(publicDir, `recover-subscription-${ts}${send ? '-send' : '-report'}.log.txt`);
  const log = (line: string) => { console.log(line); appendFileSync(publicLog, `${line}\n`); };
  const benchKey = loadBenchKey(ctx.keyPath);
  log(`recover-subscription.mts ${send ? '--send' : 'report'} ${ts}; rpc host ${ctx.rpcHost}; key ${ctx.keyFingerprint}`);
  const res = await recoverSubscription({ connection: new Connection(ctx.rpcUrl, 'confirmed'), benchKey, send, log, secrets: [ctx.rpcUrl] });
  log(`done: ${JSON.stringify({ vaults: res.vaults.length, claims: res.claims.length, claim_errors: res.claimErrors.length, sweep: res.sweepSignature })}`);
  process.exit(res.claimErrors.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(`recover-subscription.mts failed: ${publicLine(String((e as Error)?.message ?? e))}`);
    process.exit(1);
  });
}
