/**
 * S1/N1 (2026-11-30): only the program's upgrade authority opens era 0 (value_pool/ix.rs init_era,
 * chk_upgrade_authority), against the real zk_shielded build on litesvm (tools/litesvm-bridge). Every vp_init_era is
 * encoded by chain/admin.ts (vpInitEra names the ProgramData account for era 0); the refused cases edit that one
 * account. Later eras stay behind the previous era's authority, whoever holds the upgrade authority.
 * P01_LITESVM_BRIDGE and P01_ZK_SO are required: the suite never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, PublicKey, SystemProgram, type TransactionInstruction } from '@solana/web3.js';
import { Bridge, setUpgradeAuthority, type ExecResult } from './shim.js';
import { createOwned, cptableBytes, launchParams, LOADER_V3, programDataAddress, QUEUE_BYTES, vpInitEra } from '../../src/chain/admin.js';
import { pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { readU64le } from '../../src/felt.js';

const need = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`${n} is required (the litesvm suite never skips)`); return v; };
const ACCOUNT = 9100;
const AUTHORITY = 9139;
const C_AUTH = 16;
const C_CLOSED = 880;

let bridge: Bridge;
const op = Keypair.generate();
const stranger = Keypair.generate();
const pd = programDataAddress();
let original: { lamports: number; owner: string; data: Uint8Array };

const exec = (payer: Keypair, ixs: TransactionInstruction[]): Promise<ExecResult> => bridge.call<ExecResult>('exec', {
  payer: payer.publicKey.toBase58(),
  ixs: ixs.map((ix) => ({ p: ix.programId.toBase58(), a: ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), d: Buffer.from(ix.data).toString('base64') })),
});
const must = async (payer: Keypair, ixs: TransactionInstruction[], what: string) => {
  const r = await exec(payer, ixs);
  if (!r.ok) throw new Error(`${what}: ${r.err}\n${r.logs.slice(-6).join('\n')}`);
  return r;
};
const customCode = (r: ExecResult) => Number(/Custom\((\d+)\)/.exec(r.err ?? '')?.[1] ?? -1);
const refused = async (payer: Keypair, ix: TransactionInstruction, code: number, what: string) => {
  const r = await exec(payer, [ix]);
  expect(r.ok, `${what}: accepted`).toBe(false);
  expect(customCode(r), `${what}: ${r.err}\n${r.logs.slice(-4).join('\n')}`).toBe(code);
};
const rent = async (n: number) => (await bridge.call<{ lamports: number }>('rent', { len: n })).lamports;
const setRaw = async (key: PublicKey, owner: string, data: Uint8Array, lamports?: number) =>
  bridge.call('set_account', { key: key.toBase58(), lamports: lamports ?? await rent(data.length), owner, data: Buffer.from(data).toString('base64') });
const restore = () => setRaw(pd, original.owner, original.data, original.lamports);
/** the 45 metadata bytes of a loader account: tag, slot, option tag, key */
const meta = (tag: number, some: number, key: PublicKey) => {
  const d = new Uint8Array(45);
  new DataView(d.buffer).setUint32(0, tag, true);
  d[12] = some;
  d.set(key.toBytes(), 13);
  return d;
};
/** the real ProgramData with its first bytes replaced */
const patched = (head: Uint8Array) => { const d = Uint8Array.from(original.data); d.set(head, 0); return d; };

let q0: PublicKey; let c0: PublicKey;
const era0 = (signer: PublicKey) => vpInitEra(signer, 0n, launchParams({ E: 750n }), new Uint8Array(32).fill(0x5a), 64, q0, c0);
const configOf = async (era: bigint) => bridge.get(pdas.config(era));

beforeAll(async () => {
  bridge = new Bridge(need('P01_LITESVM_BRIDGE'));
  await bridge.call('add_program', { program: ZK_SHIELDED.toBase58(), path: need('P01_ZK_SO') });
  for (const k of [op, stranger]) await bridge.call('airdrop', { to: k.publicKey.toBase58(), lamports: 100_000_000_000 });
  const a = await bridge.get(pd);
  if (!a) throw new Error('litesvm wrote no ProgramData account');
  original = { lamports: a.lamports, owner: a.owner, data: Uint8Array.from(a.data) };
  const q = Keypair.generate(); const c = Keypair.generate();
  await must(op, [createOwned(op.publicKey, q.publicKey, QUEUE_BYTES, await rent(QUEUE_BYTES)), createOwned(op.publicKey, c.publicKey, cptableBytes(64), await rent(cptableBytes(64)))], 'create queue and checkpoint table');
  q0 = q.publicKey; c0 = c.publicKey;
}, 120_000);
afterAll(() => bridge?.close());

describe('era 0 opens only under the upgrade authority (S1/N1)', () => {
  it('names the loader PDA of the program id, owned by the loader, as litesvm deployed it', () => {
    expect(original.owner).toBe(LOADER_V3.toBase58());
    expect(new DataView(original.data.buffer, original.data.byteOffset).getUint32(0, true)).toBe(3);
    // litesvm deploys an immutable program: no upgrade authority
    expect(original.data[12]).toBe(0);
    const ix = era0(op.publicKey);
    expect(ix.keys).toHaveLength(9);
    expect(ix.keys[8]).toEqual({ pubkey: pd, isSigner: false, isWritable: false });
  });

  it('refuses every opening of an immutable program', async () => {
    await refused(op, era0(op.publicKey), AUTHORITY, 'immutable program, operator');
    await refused(stranger, era0(stranger.publicKey), AUTHORITY, 'immutable program, stranger');
  });

  it('refuses a stranger once the operator holds the upgrade authority', async () => {
    await setUpgradeAuthority(bridge, ZK_SHIELDED, op.publicKey);
    await refused(stranger, era0(stranger.publicKey), AUTHORITY, 'stranger');
  });

  it('refuses the upgrade authority when the ProgramData account is missing or another account', async () => {
    const missing = era0(op.publicKey);
    missing.keys.splice(8, 1);
    await refused(op, missing, ACCOUNT, 'no ProgramData account');
    // a loader-owned account elsewhere that names the operator
    const fake = Keypair.generate().publicKey;
    await setRaw(fake, LOADER_V3.toBase58(), meta(3, 1, op.publicKey));
    const elsewhere = era0(op.publicKey);
    elsewhere.keys[8] = { pubkey: fake, isSigner: false, isWritable: false };
    await refused(op, elsewhere, ACCOUNT, 'ProgramData-shaped account at another address');
    // the system program in its place
    const sys = era0(op.publicKey);
    sys.keys[8] = { pubkey: SystemProgram.programId, isSigner: false, isWritable: false };
    await refused(op, sys, ACCOUNT, 'system program as ProgramData');
  });

  it('refuses a ProgramData address the loader does not own, or that is not a ProgramData state', async () => {
    await setRaw(pd, SystemProgram.programId.toBase58(), patched(meta(3, 1, op.publicKey)), original.lamports);
    await refused(op, era0(op.publicKey), ACCOUNT, 'owner not the loader');
    for (const tag of [0, 1, 2, 4]) {
      await setRaw(pd, LOADER_V3.toBase58(), patched(meta(tag, 1, op.publicKey)), original.lamports);
      await refused(op, era0(op.publicKey), ACCOUNT, `state tag ${tag}`);
    }
    await setRaw(pd, LOADER_V3.toBase58(), meta(3, 1, op.publicKey).subarray(0, 44));
    await refused(op, era0(op.publicKey), ACCOUNT, 'ProgramData shorter than its metadata');
    await restore();
  });

  it('refuses a key left behind an empty authority, and any option tag but 1', async () => {
    for (const some of [0, 2, 255]) {
      await setRaw(pd, LOADER_V3.toBase58(), patched(meta(3, some, op.publicKey)), original.lamports);
      await refused(op, era0(op.publicKey), AUTHORITY, `option tag ${some}`);
    }
    await restore();
  });

  it('opens era 0 for the upgrade authority, who becomes the config authority', async () => {
    await setUpgradeAuthority(bridge, ZK_SHIELDED, op.publicKey);
    expect(await configOf(0n)).toBeNull();
    await must(op, [era0(op.publicKey)], 'vp_init_era(0) by the upgrade authority');
    const cfg = (await configOf(0n))!;
    expect(cfg.owner).toBe(ZK_SHIELDED.toBase58());
    expect(new PublicKey(cfg.data.subarray(C_AUTH, C_AUTH + 32)).equals(op.publicKey)).toBe(true);
    // the same era again: its accounts exist
    await refused(op, era0(op.publicKey), ACCOUNT, 'era 0 twice');
  });

  it('keeps later eras behind the previous era authority, whoever holds the upgrade authority', async () => {
    await setUpgradeAuthority(bridge, ZK_SHIELDED, stranger.publicKey);
    const q = Keypair.generate(); const c = Keypair.generate();
    await must(op, [createOwned(op.publicKey, q.publicKey, QUEUE_BYTES, await rent(QUEUE_BYTES)), createOwned(op.publicKey, c.publicKey, cptableBytes(64), await rent(cptableBytes(64)))], 'create queue and checkpoint table of era 1');
    const era1 = (signer: PublicKey) => vpInitEra(signer, 1n, launchParams({ E: 750n }), new Uint8Array(32).fill(0x5b), 64, q.publicKey, c.publicKey, pdas.config(0n));
    // the upgrade authority is not era 0's authority
    await refused(stranger, era1(stranger.publicKey), AUTHORITY, 'era 1 by the upgrade authority');
    // nor does naming the ProgramData account in place of era 0's config help
    const viaLoader = era1(stranger.publicKey);
    viaLoader.keys[8] = { pubkey: pd, isSigner: false, isWritable: false };
    await refused(stranger, viaLoader, ACCOUNT, 'era 1 naming the ProgramData account');
    expect(readU64le((await configOf(0n))!.data, C_CLOSED)).toBe(0n);
    // era 0's authority opens era 1 and closes era 0, as before S1
    await must(op, [era1(op.publicKey)], 'vp_init_era(1) by era 0 authority');
    expect(readU64le((await configOf(0n))!.data, C_CLOSED)).toBe(1n);
    const cfg1 = (await configOf(1n))!;
    expect(new PublicKey(cfg1.data.subarray(C_AUTH, C_AUTH + 32)).equals(op.publicKey)).toBe(true);
  });

  it('the client builder refuses an era 0 with a previous config and a later era without one', () => {
    expect(() => vpInitEra(op.publicKey, 0n, launchParams({ E: 750n }), new Uint8Array(32), 64, q0, c0, pdas.config(0n))).toThrow();
    expect(() => vpInitEra(op.publicKey, 1n, launchParams({ E: 750n }), new Uint8Array(32), 64, q0, c0)).toThrow();
  });
});
