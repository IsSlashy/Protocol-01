/**
 * Option d (wallet-2026-11-04): the one-time key's signer against a scripted connection. It shows the Solana Pay request,
 * asks the rest when part arrived, signs and pays its one vp_deposit as fee payer with nothing else signing, sends an
 * excess back to its sender in the same transaction, and tells the core what was and was not broadcast.
 */
import { describe, expect, it, vi } from 'vitest';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemInstruction, SystemProgram, Transaction } from '@solana/web3.js';

vi.mock('../src/relayer/chainView', async (orig) => ({
  ...(await orig<object>()),
  readPoolAccounts: async (_c: unknown, era: bigint) => ({
    era, queue: new PublicKey(new Uint8Array(32).fill(3)), cptable: new PublicKey(new Uint8Array(32).fill(4)), currentTree: 0,
    treasuryShare: 0n, depositFeeBps: 100n, nfTree: () => new PublicKey(new Uint8Array(32).fill(5)),
  }),
}));

import { oneTimeDepositSource, oneTimeKeys, oneTimeSigner, RENT_EXEMPT_EMPTY, type FundingProgress, type FundingRequest, type OneTimeConnection } from '../src/chain/oneTimeSigner.js';
import { oneTimeFunding, solanaPayUrl } from '../src/oneTimeDeposit.js';
import { DEPOSIT_CU, DEPOSIT_CU_PRICE_MICROLAMPORTS, disc, TREASURY_AUTHORITY, ZK_SHIELDED } from '../src/chain/ix.js';
import { depositKeySeed } from '../src/keys.js';

const DOOR = 500_000_000n;
const NEED = oneTimeFunding(DOOR);
const seed = depositKeySeed(new Uint8Array(32).fill(9), 4n);
const key = { index: 4n, seed, address: Keypair.fromSeed(seed).publicKey.toBase58() };
const FUNDER = Keypair.generate().publicKey.toBase58();
const X = new Uint8Array(32).map((_, i) => i);

function conn(balances: bigint[], o: { history?: number; failOnChain?: boolean; others?: Record<string, bigint> } = {}) {
  const sent: Transaction[] = [];
  let reads = 0;
  const c = {
    // the key's balance read after read; any other address from `others` (a sender that kept SOL by default)
    getBalance: vi.fn(async (a: PublicKey) => (a.toBase58() === key.address ? Number(balances[Math.min(reads++, balances.length - 1)]) : Number(o.others?.[a.toBase58()] ?? 1_000_000_000n))),
    getSignaturesForAddress: vi.fn(async () => Array.from({ length: o.history ?? 0 }, (_, i) => ({ signature: `s${i}` }))),
    getLatestBlockhash: vi.fn(async () => ({ blockhash: new PublicKey(new Uint8Array(32).fill(8)).toBase58(), lastValidBlockHeight: 100 })),
    sendRawTransaction: vi.fn(async (b: Uint8Array | Buffer) => { sent.push(Transaction.from(b)); return 'depsig'; }),
    confirmTransaction: vi.fn(async () => ({ value: { err: o.failOnChain ? { InstructionError: [2, 'Custom'] } : null } })),
    getAccountInfo: vi.fn(async () => null),
  };
  return { c: c as unknown as OneTimeConnection, raw: c, sent };
}

function screen(o: { stopAfter?: number } = {}) {
  const shown: FundingRequest[] = [];
  const updates: FundingProgress[] = [];
  let closed = 0;
  let stop: () => void = () => {};
  const stopped = new Promise<void>((ok) => { stop = ok; });
  return {
    shown, updates, closed: () => closed, stop: () => stop(),
    show(req: FundingRequest) {
      shown.push(req);
      return {
        update(p: FundingProgress) {
          updates.push(p);
          if (o.stopAfter !== undefined && updates.length >= o.stopAfter) stop();
        },
        stopped,
        close() { closed++; },
      };
    },
  };
}

const opts = (c: OneTimeConnection, s: ReturnType<typeof screen>, funders: () => Promise<string[]> = async () => [FUNDER]) => ({ connection: c, era: 0n, show: s.show, funders: async () => funders(), pollMs: 1 });

describe('the one-time key signer', () => {
  it('requires finalized expiry and a funded key with complete readable history to reprice', async () => {
    const { c, raw, sent } = conn([10_000_000n], { history: 1 });
    const tx = { meta: { err: null, preBalances: [0], postBalances: [10_000_000] }, transaction: { message: { accountKeys: [{ pubkey: key.address, signer: false }] } } };
    const epoch = vi.fn(async () => ({ absoluteSlot: 200, blockHeight: 101 }));
    const history = vi.fn(async () => [{ result: tx }]);
    const blockTime = vi.fn(async () => 10);
    Object.assign(c, { rpcEndpoint: 'https://example.invalid', getEpochInfo: epoch, getFirstAvailableBlock: async () => 5, getBlockTime: blockTime, _rpcBatchRequest: history });
    const verify = oneTimeKeys(opts(c, screen())).verifyRequote!;
    epoch.mockResolvedValueOnce({ absoluteSlot: 199, blockHeight: 100 });
    await verify(key.address, 1000);
    expect(epoch).toHaveBeenCalledTimes(2);
    expect(raw.getBalance).toHaveBeenCalledWith(new PublicKey(key.address), { commitment: 'finalized', minContextSlot: 200 });
    expect(history).toHaveBeenCalledWith([{ methodName: 'getTransaction', args: ['s0', { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 1 }] }]);
    blockTime.mockResolvedValueOnce(1500);
    await expect(verify(key.address, 1000)).rejects.toMatchObject({ code: 'requote-unverified' });
    history.mockResolvedValueOnce([{ result: null as unknown as typeof tx }]);
    await expect(verify(key.address, 1000)).rejects.toMatchObject({ code: 'requote-unverified' });
    tx.transaction.message.accountKeys[0].signer = true;
    await expect(verify(key.address, 1000)).rejects.toMatchObject({ code: 'key-used' });
    expect(sent).toEqual([]);
  });
  it('asks the exact net funding and signs the quoted treasury fee and face on the new instruction', async () => {
    const face = 1_000_000_000n;
    const fee = 10_000_000n;
    const funding = 1_010_655_833n;
    const { c, sent } = conn([funding]);
    const s = screen();
    await oneTimeSigner(opts(c, s), key).sendDeposit(face, X, fee);
    expect(s.shown[0].need).toBe(funding);
    const ix = sent[0].instructions.find(i => i.programId.equals(ZK_SHIELDED))!;
    expect(ix.data.subarray(0, 8)).toEqual(Buffer.from(disc('vp_deposit_envelope')));
    expect(ix.data.readBigUInt64LE(8)).toBe(face);
    expect(ix.data.readBigUInt64LE(16)).toBe(fee);
    expect(ix.data.subarray(24)).toEqual(Buffer.from(X));
    expect(ix.keys.at(-1)?.pubkey.equals(TREASURY_AUTHORITY)).toBe(true);
  });
  it('shows the request, waits, then the key alone signs and pays one vp_deposit and ends at 0', async () => {
    const { c, sent } = conn([0n, 0n, NEED]);
    const s = screen();
    const signer = oneTimeSigner(opts(c, s), key);
    expect(signer.address).toBe(key.address);
    expect(signer.oneTime).toEqual({ index: 4n });
    expect(await signer.sendDeposit(DOOR, X)).toBe('depsig');
    expect(s.shown).toEqual([{ address: key.address, need: NEED, door: DOOR, index: 4n }]);
    expect(s.updates[0]).toEqual({ held: 0n, state: { kind: 'waiting' }, ask: NEED, url: solanaPayUrl(key.address, NEED) });
    expect(s.updates.at(-1)).toEqual({ held: NEED, state: { kind: 'exact' }, ask: 0n, url: null });
    expect(s.closed()).toBe(1);
    expect(sent).toHaveLength(1);
    const tx = sent[0];
    expect(tx.feePayer!.toBase58()).toBe(key.address);
    expect(tx.signatures.map((x) => x.publicKey.toBase58())).toEqual([key.address]);
    expect(tx.verifySignatures()).toBe(true);
    // the deposit's fixed look: the limit, the price, vp_deposit (the treasury last, its fee is not 0), nothing else
    expect(tx.instructions.map((i) => i.programId.toBase58())).toEqual([ComputeBudgetProgram.programId.toBase58(), ComputeBudgetProgram.programId.toBase58(), ZK_SHIELDED.toBase58()]);
    expect(tx.instructions[0].data.readUInt32LE(1)).toBe(DEPOSIT_CU);
    expect(tx.instructions[1].data.readBigUInt64LE(1)).toBe(BigInt(DEPOSIT_CU_PRICE_MICROLAMPORTS));
    const dep = tx.instructions[2];
    expect(dep.keys[0].pubkey.toBase58()).toBe(key.address);
    expect(dep.keys[0].isSigner).toBe(true);
    expect(dep.keys.at(-1)!.pubkey.toBase58()).toBe(TREASURY_AUTHORITY.toBase58());
    expect(dep.keys.filter((k) => k.isSigner)).toHaveLength(1);
    expect(dep.data.readBigUInt64LE(8)).toBe(DOOR);
    expect(Buffer.from(dep.data.subarray(16, 48)).toString('hex')).toBe(Buffer.from(X).toString('hex'));
  });

  it('part arrived: it asks the rest, to the same key', async () => {
    const { c } = conn([0n, 200_000_000n, NEED]);
    const s = screen();
    await oneTimeSigner(opts(c, s), key).sendDeposit(DOOR, X);
    const rest = NEED - 200_000_000n;
    expect(s.updates[1]).toEqual({ held: 200_000_000n, state: { kind: 'short', missing: rest }, ask: rest, url: solanaPayUrl(key.address, rest) });
  });

  it('more than asked: the extra goes back to its sender in the deposit transaction', async () => {
    const { c, sent } = conn([NEED + 1_234_567n]);
    const s = screen();
    const funders = vi.fn(async () => [key.address, FUNDER]);
    await oneTimeSigner(opts(c, s, funders), key).sendDeposit(DOOR, X);
    const tx = sent[0];
    expect(tx.instructions).toHaveLength(4);
    const back = tx.instructions[3];
    expect(back.programId.toBase58()).toBe(SystemProgram.programId.toBase58());
    const t = SystemInstruction.decodeTransfer(back);
    expect(t.fromPubkey.toBase58()).toBe(key.address);
    expect(t.toPubkey.toBase58()).toBe(FUNDER);
    expect(t.lamports).toBe(1_234_567n);
  });

  it('a small extra to a sender left at 0 would fail on chain: the deposit waits, nothing is sent; a sender with SOL gets it back', async () => {
    // Solana's default rent for an empty account (3,480 x 2 x 128), the bar a system transfer must clear
    expect(RENT_EXEMPT_EMPTY).toBe(890_880n);
    const dust = RENT_EXEMPT_EMPTY - 1n;
    const a = conn([NEED + dust], { others: { [FUNDER]: 0n } });
    const e = await oneTimeSigner(opts(a.c, screen()), key).sendDeposit(DOOR, X).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'over-funded-dust' });
    expect((e as { depositNotSent?: boolean }).depositNotSent).toBeUndefined();
    expect(a.sent).toHaveLength(0);
    // the same extra to a sender that holds SOL goes back with the deposit
    const b = conn([NEED + dust], { others: { [FUNDER]: 1n } });
    await oneTimeSigner(opts(b.c, screen()), key).sendDeposit(DOOR, X);
    expect(SystemInstruction.decodeTransfer(b.sent[0].instructions[3]).lamports).toBe(dust);
    // an extra at the bar goes back even to a sender at 0 (no read of its balance)
    const c = conn([NEED + RENT_EXEMPT_EMPTY], { others: { [FUNDER]: 0n } });
    await oneTimeSigner(opts(c.c, screen()), key).sendDeposit(DOOR, X);
    expect(c.sent).toHaveLength(1);
    expect(c.raw.getBalance.mock.calls.every(([p]) => (p as PublicKey).toBase58() === key.address)).toBe(true);
  });

  it('the deposit source never signs, it hands the core its keys', async () => {
    const src = oneTimeDepositSource(opts(conn([0n]).c, screen()));
    expect(src.address).toBe('');
    expect(src.oneTimeKeys?.bind(key).address).toBe(key.address);
    await expect(src.sendDeposit(DOOR, X)).rejects.toThrow('never signs');
  });

  it('more than asked with no sender read: refused, and not as "not sent" (the key holds the SOL)', async () => {
    const { c, sent } = conn([NEED + 1n]);
    const s = screen();
    const e = await oneTimeSigner(opts(c, s, async () => []), key).sendDeposit(DOOR, X).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'over-funded' });
    expect((e as { depositNotSent?: boolean }).depositNotSent).toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(s.closed()).toBe(1);
  });

  it('stopped before anything arrived: nothing was broadcast', async () => {
    const { c, sent } = conn([0n]);
    const s = screen({ stopAfter: 2 });
    const e = await oneTimeSigner(opts(c, s), key).sendDeposit(DOOR, X).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'funding-stopped', depositNotSent: true });
    expect(sent).toHaveLength(0);
    expect(s.closed()).toBe(1);
  });

  it('stopped after part arrived: the deposit stays pending (not "not sent")', async () => {
    const { c } = conn([0n, 1_000_000n]);
    const s = screen({ stopAfter: 2 });
    const e = await oneTimeSigner(opts(c, s), key).sendDeposit(DOOR, X).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'funding-stopped-partly' });
    expect((e as { depositNotSent?: boolean }).depositNotSent).toBeUndefined();
  });

  it('a deposit that fails on chain is an error, not "not sent"', async () => {
    const { c } = conn([NEED], { failOnChain: true });
    const e = await oneTimeSigner(opts(c, screen()), key).sendDeposit(DOOR, X).catch((x: unknown) => x);
    expect((e as Error).message).toContain('failed on chain');
    expect((e as { depositNotSent?: boolean }).depositNotSent).toBeUndefined();
  });

  it('a resumed key that spent its funding is refused before any request is shown', async () => {
    const { c, sent } = conn([0n], { history: 2 });
    const s = screen();
    await expect(oneTimeSigner(opts(c, s), key, { resume: true }).sendDeposit(DOOR, X)).rejects.toMatchObject({ code: 'key-used' });
    expect(s.shown).toHaveLength(0);
    expect(sent).toHaveLength(0);
    // a resumed key never funded shows the request again
    const c2 = conn([0n, NEED]);
    const s2 = screen();
    await oneTimeSigner(opts(c2.c, s2), key, { resume: true }).sendDeposit(DOOR, X);
    expect(s2.shown).toHaveLength(1);
    // a resumed key that holds its funding deposits it
    const c3 = conn([NEED], { history: 1 });
    await oneTimeSigner(opts(c3.c, screen()), key, { resume: true }).sendDeposit(DOOR, X);
    expect(c3.sent).toHaveLength(1);
  });

  it('a seed that does not give the address is refused', () => {
    const { c } = conn([0n]);
    expect(() => oneTimeSigner(opts(c, screen()), { ...key, address: FUNDER })).toThrow();
  });

  it('funders leave the key itself out; fresh means no transaction ever named the key', async () => {
    const { c } = conn([0n]);
    const s = oneTimeSigner(opts(c, screen(), async () => [key.address, FUNDER]), key);
    expect(await s.funders!()).toEqual([FUNDER]);
    expect(await oneTimeKeys(opts(conn([0n]).c, screen())).fresh!(key.address)).toBe(true);
    expect(await oneTimeKeys(opts(conn([0n], { history: 1 }).c, screen())).fresh!(key.address)).toBe(false);
    const bound = oneTimeKeys(opts(c, screen())).bind(key);
    expect(bound.address).toBe(key.address);
  });

  it('D17 (merge-2026-11-08 repair): the core\'s spacing gate runs once the key is funded, right before it signs; a refusal sends nothing and is not "not sent"', async () => {
    const order: string[] = [];
    const a = conn([0n, NEED]);
    a.raw.getLatestBlockhash.mockImplementation(async () => { order.push('blockhash'); return { blockhash: new PublicKey(new Uint8Array(32).fill(8)).toBase58(), lastValidBlockHeight: 100 }; });
    const s = screen();
    await oneTimeSigner(opts(a.c, s), key, { beforeBroadcast: () => { order.push(`gate after ${s.updates.length} reads, ${s.updates.at(-1)!.state.kind}`); } }).sendDeposit(DOOR, X);
    expect(order).toEqual(['gate after 2 reads, exact', 'blockhash']);
    expect(a.sent).toHaveLength(1);
    // too soon: it throws, nothing is broadcast, and the key keeps its funding (the deposit stays pending)
    const b = conn([NEED]);
    const s2 = screen();
    const spacing = Object.assign(new Error('one deposit per wallet at a time'), { code: 'deposit-spacing' });
    const e = await oneTimeSigner(opts(b.c, s2), key, { beforeBroadcast: () => { throw spacing; } }).sendDeposit(DOOR, X).catch((x: unknown) => x);
    expect(e).toBe(spacing);
    expect((e as { depositNotSent?: boolean }).depositNotSent).toBeUndefined();
    expect(b.raw.sendRawTransaction).not.toHaveBeenCalled();
    expect(s2.closed()).toBe(1);
    // the binding hands the gate on (OneTimeKeys.bind)
    const c = conn([NEED]);
    await expect(oneTimeKeys(opts(c.c, screen())).bind(key, { beforeBroadcast: () => { throw spacing; } }).sendDeposit(DOOR, X)).rejects.toBe(spacing);
    expect(c.raw.sendRawTransaction).not.toHaveBeenCalled();
  });
});
