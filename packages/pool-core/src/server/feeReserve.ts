import { SystemProgram, Transaction, type Connection, type Keypair } from '@solana/web3.js';
import { createHash } from 'node:crypto';
import { decodeFeeReserve, feeReserveActive, pdas, refillPreview, vpRefillRelayer, ZK_SHIELDED } from '../chain/index';
import { withCuLimit } from '../chain/cuLimits';
import { b58 } from '../relayer/runner';
import type { KeyValueStore } from '../vault';

type ReserveRpc = Pick<Connection, 'getGenesisHash' | 'getMultipleAccountsInfo' | 'getMinimumBalanceForRentExemption' |
  'getLatestBlockhash' | 'getFeeForMessage' | 'sendRawTransaction' | 'getSignatureStatuses' | 'getEpochInfo' | 'getTransaction'>;
type Pending = { signature: string; lastValidBlockHeight: number };
/** `now`: the wall clock in ms (Date.now), the estimate of the cluster clock that the refill cap of D79 reads. */
type Options = { conn: ReserveRpc; era: bigint; signer: Keypair; store?: KeyValueStore; log(line: string): void; now?: () => number };
const CONFIG_MAGIC = Buffer.from('P1V2CFG\0');

/** Five minutes between checks by default. Zero disables the observer; a positive interval is at least one minute. */
export function reserveInterval(value?: string): number {
  if (!value?.trim()) return 300_000;
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2_147_483_647) throw new RangeError('Invalid P01_V2_FEE_RESERVE_EVERY_MS');
  return ms === 0 ? 0 : Math.max(ms, 60_000);
}

function lamports(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid RPC balance');
  return BigInt(value);
}

function parsePending(raw: Uint8Array): Pending {
  const item = JSON.parse(new TextDecoder().decode(raw)) as Pending;
  if (typeof item?.signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(item.signature) || !Number.isSafeInteger(item.lastValidBlockHeight) || item.lastValidBlockHeight < 0) {
    throw new Error('Invalid fee reserve journal');
  }
  return item;
}

/** The account snapshot, funding instruction and journal are independent of all user payment/submit handlers. */
export function createFeeReserveWorker({ conn, era, signer, store, log, now = Date.now }: Options) {
  const reserve = pdas.feeReserve(era);
  const poolConfig = pdas.config(era);
  const relayer = signer.publicKey;
  let journalKey: string | undefined;
  let lastReport = '';
  let running: Promise<string> | undefined;
  function report(state: string, details = '') {
    const line = `fee reserve: state=${state} era=${era}${details ? ' ' + details : ''}`;
    if (lastReport !== line) log(line);
    lastReport = line;
    return state;
  }

  async function reconcile(key: string, pending: Pending) {
    const { signature, lastValidBlockHeight } = pending;
    const reference = `signature=${signature}`;
    const statuses = await conn.getSignatureStatuses([signature], { searchTransactionHistory: true });
    const status = statuses.value[0];
    if (!status) {
      const root = await conn.getEpochInfo('finalized');
      // Even an archival miss is inconclusive if its RPC backend has not reached the expiry observation.
      if (root.blockHeight === undefined || root.blockHeight <= lastValidBlockHeight || statuses.context.slot < root.absoluteSlot) {
        return report('pending', reference);
      }
      await store!.delete(key);
      return report('expired-unobserved', reference);
    }
    if (status.confirmationStatus !== 'finalized' && status.confirmations !== null) return report('pending', reference);
    if (status.err) {
      await store!.delete(key);
      return report('failed', reference);
    }
    // Only the confirmed transaction's own account deltas measure a refill. A later balance can include other work.
    const tx = await conn.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
    let measured = 'amount=unavailable';
    if (tx?.meta && !tx.meta.err) {
      const keys = tx.transaction.message.staticAccountKeys;
      const source = keys.findIndex(k => k.equals(reserve));
      const recipient = keys.findIndex(k => k.equals(relayer));
      if (source >= 0 && recipient >= 0 && [tx.meta.preBalances[source], tx.meta.postBalances[source],
        tx.meta.preBalances[recipient], tx.meta.postBalances[recipient], tx.meta.fee].every(n => Number.isSafeInteger(n) && n >= 0)) {
        const delta = lamports(tx.meta.preBalances[source]) - lamports(tx.meta.postBalances[source]);
        const net = lamports(tx.meta.postBalances[recipient]) - lamports(tx.meta.preBalances[recipient]);
        const fee = lamports(tx.meta.fee);
        if (delta >= 0n && delta === net + fee) measured = `reserve_debit_lamports=${delta} relayer_net_lamports=${net} network_fee_lamports=${fee}`;
      }
    }
    report('finalized', reference + ' ' + measured);
    await store!.delete(key);
    return 'finalized';
  }

  async function check() {
    if (store) {
      journalKey ??= createHash('sha256').update(`${await conn.getGenesisHash()}:${reserve.toBase58()}:${relayer.toBase58()}`).digest('hex');
      const pending = await store.get(journalKey);
      if (pending) return reconcile(journalKey, parsePending(pending));
    }
    const [eraAccount, pool, feePayer] = await conn.getMultipleAccountsInfo([poolConfig, reserve, relayer], 'finalized');
    if (!eraAccount || !pool) return report('not-configured');
    if (eraAccount.executable || !eraAccount.owner.equals(ZK_SHIELDED) || eraAccount.data.length < 16
      || !eraAccount.data.subarray(0, 8).equals(CONFIG_MAGIC) || eraAccount.data.readBigUInt64LE(8) !== era
      || pool.executable || !pool.owner.equals(ZK_SHIELDED)) return report('ineligible-reserve');
    let config: ReturnType<typeof decodeFeeReserve>;
    try {
      if (!feeReserveActive(eraAccount.data)) return report('not-configured');
      config = decodeFeeReserve(pool.data);
    } catch { return report('ineligible-reserve'); }
    if (config.era !== era || !config.relayer.equals(relayer) || config.targetLamports <= 0n) return report('ineligible-reserve');
    // D79: a reserve installed before the refill cap refuses refills until the authority migrates it (vp_set_refill_period)
    if (config.layout !== 2) return report('legacy-reserve');
    if (!store || !journalKey) return report('read-only-no-journal');
    if (!feePayer || feePayer.executable || feePayer.data.length !== 0 || !feePayer.owner.equals(SystemProgram.programId)) return report('unfunded-or-invalid-relayer');
    const balance = lamports(feePayer.lamports);
    // Hysteresis batches public refills instead of following individual deposits or relayer expenses.
    if (balance * 5n >= config.targetLamports * 4n) return report('above-threshold');
    const rent = lamports(await conn.getMinimumBalanceForRentExemption(pool.data.length, 'finalized'));
    const available = lamports(pool.lamports) - rent;
    if (available <= 0n) return report('reserve-empty');
    // D79: at most one target per period; the program reads the cluster clock, this the wall clock (an estimate)
    const amount = refillPreview(config, { relayerLamports: balance, reserveLamports: lamports(pool.lamports), reserveRent: rent, now: BigInt(Math.floor(now() / 1000)) });
    const cap = `period_start=${config.periodStart} period_secs=${config.periodSecs} refilled=${config.refilledLamports}`;
    if (amount === 0n) return report('period-cap', cap);
    const lt = await conn.getLatestBlockhash('confirmed');
    const tx = new Transaction({ feePayer: relayer, ...lt }).add(...withCuLimit([vpRefillRelayer(relayer, era, relayer)]));
    const price = (await conn.getFeeForMessage(tx.compileMessage(), 'confirmed')).value;
    if (price === null) return report('fee-unavailable');
    const fee = lamports(price);
    if (balance < fee) return report('relayer-cannot-pay-fee');
    if (available <= fee || config.targetLamports - balance <= fee) return report('refill-below-fee');
    if (amount <= fee) return report('period-cap', cap);
    tx.sign(signer);
    const signature = b58(tx.signature!);
    const bytes = tx.serialize();
    await store.put(journalKey, new TextEncoder().encode(JSON.stringify({ signature, lastValidBlockHeight: lt.lastValidBlockHeight } satisfies Pending)));
    try {
      const ack = await conn.sendRawTransaction(bytes, { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 2 });
      if (ack !== signature) return report('broadcast-unconfirmed', `signature=${signature}`);
      return report('submitted', `signature=${signature}`);
    } catch {
      // An RPC timeout can occur after the transaction has landed. Keep its public signature, never sign a substitute here.
      return report('broadcast-unconfirmed', `signature=${signature}`);
    }
  }
  return {
    tick(): Promise<string> {
      running ??= check().catch(() => report('check-unavailable')).finally(() => { running = undefined; });
      return running;
    },
  };
}
