/**
 * Option d (founder pick 2026-10-15; wallet-2026-11-04): the signer of a one-time deposit key. The core draws the key
 * from the 24 words (wallet/core.ts drawOneTimeKey) and hands its seed here; this asks the screen to show the Solana Pay
 * request (oneTimeDeposit.ts), waits until the key holds what its deposit spends, then the key signs and pays its one
 * vp_deposit and ends at 0. Nothing here touches the user's wallet or any other key.
 *
 * - Short: the screen asks for the rest, to the same key.
 * - Over: the extra goes back to the address that sent it, in the deposit transaction itself (a system transfer after
 *   vp_deposit; the program allows other instructions next to the one deposit, value_pool/ix.rs one_deposit), so the
 *   key still ends at 0. That address is already the key's funder on chain: this adds no link. It cannot wait for a
 *   second transaction: the runtime refuses a transaction that leaves an account between 0 and its rent-exempt
 *   minimum, so a deposit leaving a small extra on the key would fail. The same rule refuses a small extra sent back
 *   to a sender left at 0: that deposit waits (code 'over-funded-dust') until the sender holds SOL again.
 * - Stopped by the user before anything arrived: nothing was broadcast (`depositNotSent`, the core marks the entry).
 *   Stopped after part arrived: the deposit stays pending and can be finished later with the same key
 *   (StyxWallet.resumeOneTime).
 * - Resume of a key that holds nothing but has a history: it already spent its funding (its deposit landed or is on its
 *   way), so it is refused, never funded twice.
 */
import { Keypair, PublicKey, SystemProgram, Transaction, type Connection } from '@solana/web3.js';
import { readU64le } from '../../../src/felt';
import { fundingState, LAMPORTS_PER_SIGNATURE, oneTimeFunding, solanaPayUrl, type FundingState } from '../oneTimeDeposit';
import type { DepositSigner, OneTimeKeys } from '../wallet/types';
import { readPoolAccounts } from '../relayer/chainView';
import { vpDeposit, vpDepositEnvelope } from './ix';
import { F } from '../constants';
import { assertDepositTerms } from '../fixedEnvelope';
import { rawBatchOfConnection, readTxsAnyVersion } from '../../../src/chain/txLogs';

/** What the screen shows of one funding. */
export interface FundingRequest {
  /** the one-time key the funding goes to */
  address: string;
  /** what the key must hold in all */
  need: bigint;
  door: bigint;
  index: bigint;
}

export interface FundingProgress {
  held: bigint;
  state: FundingState;
  /** what to send now (all of it, or the rest), 0 once funded */
  ask: bigint;
  /** the Solana Pay request for `ask`, null once funded */
  url: string | null;
}

/** The screen of one funding: shown by `show`, updated at every read, closed when the deposit ends either way. */
export interface FundingView {
  update(p: FundingProgress): void;
  /** settles when the user stops waiting */
  stopped: Promise<void>;
  close(): void;
}

export type OneTimeConnection = Pick<Connection, 'getBalance' | 'getSignaturesForAddress' | 'getLatestBlockhash' | 'sendRawTransaction' | 'confirmTransaction' | 'getAccountInfo'>
  & Partial<Pick<Connection, 'getEpochInfo' | 'getFirstAvailableBlock' | 'getBlockTime' | 'rpcEndpoint'>>;

export interface OneTimeSignerOptions {
  connection: OneTimeConnection;
  era: bigint;
  show(req: FundingRequest): FundingView;
  /** the wallets that sent SOL to `address`, newest first (the app's own funders read); [0] gets an excess back */
  funders(address: string): Promise<string[]>;
  pollMs?: number;
  lamportsPerSignature?: bigint;
}

/**
 * The rent-exempt minimum of an account with no data under Solana's default rent: 3,480 lamports per byte-year, two
 * years, the 128 bytes every account is counted for (solana-rent DEFAULT_LAMPORTS_PER_BYTE_YEAR, ACCOUNT_STORAGE_OVERHEAD).
 * A system transfer may not leave an account between 0 and this.
 */
export const RENT_EXEMPT_EMPTY = 3_480n * 2n * 128n;

/** a failure before anything was broadcast, flagged for the core (DepositSigner.sendDeposit) */
function notSent(e: Error): Error {
  return Object.assign(e, { depositNotSent: true });
}

export class FundingStoppedError extends Error {
  constructor(readonly code: 'funding-stopped' | 'funding-stopped-partly', msg: string) {
    super(msg);
    this.name = 'FundingStoppedError';
  }
}

/**
 * What the screens pass to StyxWallet.deposit for a one-time deposit: not a signer itself (it never signs), the source
 * of the key the core draws for that deposit.
 */
export function oneTimeDepositSource(o: OneTimeSignerOptions): DepositSigner {
  return {
    address: '',
    oneTimeKeys: oneTimeKeys(o),
    async sendDeposit() {
      throw new Error('a one-time deposit source never signs: the core draws a key and its signer signs');
    },
  };
}

/** The one-time keys of a balance on this connection: freshness read and signer (StyxWallet.deposit draws them). */
export function oneTimeKeys(o: OneTimeSignerOptions): OneTimeKeys {
  return {
    async fresh(address) {
      // any transaction that named the key (a funding, a deposit) makes it used
      const s = await o.connection.getSignaturesForAddress(new PublicKey(address), { limit: 1 }, 'confirmed');
      return s.length === 0;
    },
    async verifyRequote(address, createdAt) {
      try {
        await verifyRequote(o, new PublicKey(address), createdAt);
      } catch (error) {
        if ((error as { code?: string })?.code === 'key-used') throw error;
        throw Object.assign(new Error('Cannot verify the funding address history yet'), { code: 'requote-unverified' });
      }
    },
    bind(key, b) {
      return oneTimeSigner(o, key, b);
    },
  };
}

// Previous clients only kept the signature after confirmation. A lost RPC response
// is indistinguishable from an unsent deposit in those vaults.
async function verifyRequote(o: OneTimeSignerOptions, key: PublicKey, createdAt: number): Promise<void> {
  const c = o.connection;
  const uncertain = () => Object.assign(new Error('Cannot verify the funding address history yet'), { code: 'requote-unverified' });
  if (!c.getEpochInfo || !c.getFirstAvailableBlock || !c.getBlockTime || !c.rpcEndpoint) throw uncertain();
  const batch = rawBatchOfConnection(c as Pick<Connection, 'rpcEndpoint'>);
  // All one-time deposits use a fresh confirmed blockhash, never a durable nonce.
  const { lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  const deadline = Date.now() + 180_000;
  let root = await c.getEpochInfo('finalized');
  while (root.blockHeight === undefined || root.blockHeight <= lastValidBlockHeight) {
    if (Date.now() >= deadline) throw uncertain();
    await new Promise(resolve => setTimeout(resolve, o.pollMs ?? 3_000));
    root = await c.getEpochInfo('finalized');
  }
  // A pruned node cannot establish whether this key already spent and later received more SOL.
  const first = await c.getFirstAvailableBlock();
  if (first > 0) {
    const time = await c.getBlockTime(first);
    if (time === null || !Number.isFinite(createdAt) || time >= createdAt) throw uncertain();
  }
  const held = await c.getBalance(key, { commitment: 'finalized', minContextSlot: root.absoluteSlot });
  if (!Number.isSafeInteger(held) || held <= 0) throw uncertain();
  let before: string | undefined;
  let foundFunding = false;
  for (;;) {
    const rows = await c.getSignaturesForAddress(key, { limit: 20, before, minContextSlot: root.absoluteSlot }, 'finalized');
    const sigs = rows.filter(row => !row.err).map(row => row.signature);
    type FundingTx = { meta: { err: unknown; preBalances: number[]; postBalances: number[] }; transaction: { message: { accountKeys: { pubkey: string; signer: boolean }[] } } };
    const txs = await readTxsAnyVersion(batch, sigs, { commitment: 'finalized', encoding: 'jsonParsed' }) as (FundingTx | null)[];
    for (const tx of txs) {
      if (!tx?.meta || tx.meta.err !== null) throw uncertain();
      const accounts = tx.transaction.message.accountKeys;
      const i = accounts.findIndex(a => a.pubkey === key.toBase58());
      if (i < 0 || typeof accounts[i].signer !== 'boolean') throw uncertain();
      if (accounts[i].signer) throw Object.assign(new Error('The funding key already signed a successful transaction'), { code: 'key-used' });
      if (tx.meta.postBalances[i] > tx.meta.preBalances[i]) foundFunding = true;
    }
    if (rows.length < 20) break;
    const next = rows[rows.length - 1].signature;
    if (before === next || Date.now() >= deadline) throw uncertain();
    before = next;
  }
  if (!foundFunding) throw uncertain();
}

export function oneTimeSigner(o: OneTimeSignerOptions, key: { index: bigint; seed: Uint8Array; address: string }, b: { resume?: boolean; beforeBroadcast?: () => void } = {}): DepositSigner {
  const kp = Keypair.fromSeed(key.seed);
  if (kp.publicKey.toBase58() !== key.address) throw new Error('one-time key: the seed does not give this address');
  const pollMs = o.pollMs ?? 3_000;
  const lps = o.lamportsPerSignature ?? LAMPORTS_PER_SIGNATURE;
  const balance = async () => BigInt(await o.connection.getBalance(kp.publicKey, 'confirmed'));
  return {
    address: key.address,
    oneTime: { index: key.index },
    funders: async () => (await o.funders(key.address)).filter((a) => a !== key.address),
    async sendDeposit(door, x, expectedEnvelopeFee, expectedPrepaid) {
      // D75: the key holds the door, the credit beyond it the quote showed (F or 3F) and the deposit fee
      const need = oneTimeFunding(door, lps) + (expectedEnvelopeFee === undefined ? 0n : (expectedPrepaid ?? F) + expectedEnvelopeFee);
      if (b.resume) {
        // a key at 0 with a history spent its funding already: never funded twice
        const [held, hist] = await Promise.all([balance(), o.connection.getSignaturesForAddress(kp.publicKey, { limit: 1 }, 'confirmed')]);
        if (held === 0n && hist.length > 0) throw Object.assign(new Error('this one-time deposit key was already used'), { code: 'key-used' });
      }
      const view = o.show({ address: key.address, need, door, index: key.index });
      let stopped = false;
      void view.stopped.then(() => { stopped = true; });
      const nap = () => new Promise<void>((ok) => {
        const t = setTimeout(ok, pollMs);
        void view.stopped.then(() => { clearTimeout(t); ok(); });
      });
      try {
        let held = 0n;
        let st: FundingState = { kind: 'waiting' };
        for (;;) {
          held = await balance();
          st = fundingState(held, need);
          const ask = st.kind === 'waiting' ? need : st.kind === 'short' ? st.missing : 0n;
          view.update({ held, state: st, ask, url: ask > 0n ? solanaPayUrl(key.address, ask) : null });
          if (st.kind === 'exact' || st.kind === 'over') break;
          if (stopped) {
            // nothing arrived: nothing left the user's hands through us; part arrived: it stays on the key, pending
            if (held === 0n) throw notSent(new FundingStoppedError('funding-stopped', 'the funding was stopped before anything arrived'));
            throw new FundingStoppedError('funding-stopped-partly', 'the funding was stopped after part of it arrived: it waits on its one-time key');
          }
          await nap();
        }
        // funded: from here on the key holds the user's SOL, so no failure is "not sent": the deposit stays pending
        const pa = await readPoolAccounts(o.connection as Connection, o.era);
        assertDepositTerms(door, expectedEnvelopeFee, pa, expectedPrepaid);
        const limbs = [0, 1, 2, 3].map((i) => readU64le(x, 8 * i));
        const ixs = expectedEnvelopeFee === undefined ? vpDeposit(kp.publicKey, pa, door, limbs)
          : vpDepositEnvelope(kp.publicKey, pa, door, expectedEnvelopeFee, limbs, expectedPrepaid);
        if (st.kind === 'over') {
          const back = (await o.funders(key.address)).find((a) => a !== key.address);
          if (!back) throw Object.assign(new Error('more than asked arrived and its sender could not be read'), { code: 'over-funded' });
          if (st.excess < RENT_EXEMPT_EMPTY && (await o.connection.getBalance(new PublicKey(back), 'confirmed')) === 0) {
            throw Object.assign(new Error('a little more than asked arrived and its sender holds nothing: it cannot be sent back yet'), { code: 'over-funded-dust' });
          }
          ixs.push(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: new PublicKey(back), lamports: st.excess }));
        }
        // D17 (merge-2026-11-08 repair): the core's spacing check, at the moment the deposit would go out (the funding may
        // have arrived long after the press); a refusal leaves the funding on the key and the deposit pending
        b.beforeBroadcast?.();
        const bh = await o.connection.getLatestBlockhash('confirmed');
        const tx = new Transaction({ feePayer: kp.publicKey, recentBlockhash: bh.blockhash }).add(...ixs);
        tx.sign(kp);
        const sig = await o.connection.sendRawTransaction(tx.serialize());
        const res = await o.connection.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
        if (res.value.err) throw new Error('the deposit failed on chain');
        return sig;
      } finally {
        view.close();
      }
    },
  };
}
