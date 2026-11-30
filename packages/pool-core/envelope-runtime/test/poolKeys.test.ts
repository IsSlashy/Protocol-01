/**
 * D76 (founder 2026-11-30): the same 24 words gave the same public values in the classic pool and in the envelope pool
 * (v1-code lane, crossPoolKeys.test.ts on save/2026-11-30/v1-code 3bbdc7b8): the x of recoverable deposit i, logged in
 * the clear by both programs, the owner o and X-Wing key of static address d, and the owner and secret of request i.
 * The envelope wallet now draws everything it hands out from its own pool secret (keys.ts poolSecret: the words'
 * secret, a label, the program id and the config), and still finds what it made before from the words' secret itself.
 * The cross-pool checks fail on master 472113ff, where every value matches the classic one.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { F, LAMPORTS_PER_SOL as SOL } from '../src/constants';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';
import { betaI, betaStatic, depI, depositKeySeed, deriveKeys, msFromWords, newMasterSecret, poolSecret, reqI, wordsOf } from '../src/keys';
import { decodeRequest, depositX, encodeRequest, LEGACY_REQUEST_VERSION, requestTag } from '../src/notes';
import { decodeStatic, encodeStatic, staticKeys } from '../src/staticAddr';
import { scanEvents } from '../src/wallet/scan';
import type { DepositSigner } from '../src/wallet/types';
import { platformCsprng, randomBytes } from '../../src/rng';
import { NoteHashes as ClassicHashes } from '../../src/hashes';
import * as ck from '../../src/keys';
import { depositX as classicDepositX, requestTag as classicRequestTag } from '../../src/notes';
import { fromHex } from '../../src/felt';
import { encodeStatic as classicEncodeStatic, staticKeys as classicStaticKeys } from '../../src/staticAddr';
import { loadV2WasmNode } from '../../src/prover/nodeWasm';
import { h, makeWallet } from './fixture';
import { fresh, world } from './world';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const params = { C_note: ENVELOPE_NOTE_CAP, claimsOn: true, doors: [...ENVELOPE_FUNDING_DOORS], depositFeeBps: 0n };
const signerAddress = (seed: Uint8Array) => new PublicKey(ed25519.getPublicKey(seed)).toBase58();
const D = [1, 2, 3, 4, 5];
const I = Array.from({ length: 12 }, (_, k) => BigInt(k));

/** where an envelope note sits (leaf index, tree, era, rho) and the first nullifier of a payment that carries records */
type At = { nf1: Uint8Array; rho: Uint8Array; idx: bigint; g: bigint; era: bigint };

/**
 * what the classic wallet hands out for these words (packages/pool-core/src and its own WASM), first addresses and
 * indices: also the nullifier deposit i would have at the envelope note's very position, and the tag of request i in
 * a record of the same payment (the same nf_1)
 */
function classicValues(words: string[], at: At): Map<string, string> {
  const ch = new ClassicHashes(loadV2WasmNode());
  const ms = ck.msFromWords(words);
  const nk = ch.nk(ck.deriveKeys(ms).sk);
  const out = new Map<string, string>();
  for (const d of D) {
    out.set(hex(ch.owner(nk, BigInt(d), ck.betaStatic(ms, d))), `static${d}.o`);
    out.set(hex(classicStaticKeys(ms, d).pk), `static${d}.pk`);
  }
  for (const i of I) {
    const { psi, r } = ck.depI(ms, i);
    const beta = ck.betaI(ms, i);
    out.set(hex(classicDepositX(ch, nk, 0n, beta, psi, r).x), `deposit${i}.x`);
    out.set(hex(ch.nullifier(nk, beta, at.rho, psi, at.idx, at.g, at.era)), `deposit${i}.nf`);
    out.set(hex(ch.owner(nk, 0n, beta)), `request${i}.o`);
    const S = ck.reqI(ms, i);
    out.set(hex(S), `request${i}.S`);
    out.set(hex(classicRequestTag(S.subarray(0, 32), at.nf1, 0, 0)), `request${i}.tag`);
  }
  return out;
}

/** the one-time deposit signers the envelope wallet drew before D76, from the words' secret itself */
const legacySigners = (ms: Uint8Array) => new Map(I.map((i) => [signerAddress(depositKeySeed(ms, i)), `signer${i}`]));

/** a signer that funds a deposit from `payer` in the simulated pool */
function plainSigner(w: ReturnType<typeof world>, seen?: (x: Uint8Array) => void): DepositSigner {
  const payer = fresh(), funder = fresh();
  return {
    address: payer.toBase58(), funders: async () => [funder.toBase58()],
    sendDeposit: async (door, x) => (seen?.(x), w.sim.deposit(payer.toBytes(), door + F, x, funder.toBytes())),
  };
}

describe('D76: the envelope pool draws its keys from its own secret', () => {
  it('poolSecret: one secret per program id and config, none equal to the words secret', () => {
    const ms = newMasterSecret(platformCsprng);
    const pool = { deployment: new Uint8Array(32).fill(8), config: new Uint8Array(32).fill(7) };
    const s = poolSecret(ms, pool);
    expect(s).toHaveLength(32);
    expect(hex(poolSecret(ms.slice(), { deployment: pool.deployment.slice(), config: pool.config.slice() }))).toBe(hex(s));
    const others = [
      poolSecret(ms, { ...pool, config: new Uint8Array(32).fill(9) }),
      poolSecret(ms, { ...pool, deployment: new Uint8Array(32).fill(9) }),
      // program id and config are not interchangeable
      poolSecret(ms, { deployment: pool.config, config: pool.deployment }),
      poolSecret(newMasterSecret(platformCsprng), pool),
    ];
    expect(new Set([hex(s), hex(ms), ...others.map(hex)]).size).toBe(6);
    // the layout every address and deposit of the pool depends on: HKDF-SHA256(ms, empty salt, label || program id ||
    // config), a vector computed with @noble/hashes directly (2026-11-30)
    expect(hex(poolSecret(new Uint8Array(32).fill(1), pool))).toBe('9cc6cbae96370a27e2615ab7a6ee8a6c2786dc87ca1431758b0e4d4b28b08f0f');
    expect(() => poolSecret(ms.subarray(1), pool)).toThrow(/32 bytes/);
    expect(() => poolSecret(ms, { ...pool, config: new Uint8Array(31) })).toThrow(/32-byte/);
    expect(() => poolSecret(ms, { ...pool, deployment: new Uint8Array(33) })).toThrow(/32-byte/);
  });

  it('the same words: before D76 the envelope keys were the classic ones; the wallet now shares no public value with the classic pool', async () => {
    const w = world({ params });
    const o = w.mk();
    const { words } = await o.wal.create({ mode: 'recoverable' });
    const ms = msFromWords(words);
    const nk = h.nk(deriveKeys(ms).sk);

    // what the wallet hands out now, through its own API
    const got = new Map<string, string>();
    const nf1 = randomBytes(platformCsprng, 32);
    for (let k = 0; k < 3; k++) {
      const a = decodeStatic((await o.wal.staticAddress()).text);
      got.set(`static${a.d}.o`, hex(a.o));
      got.set(`static${a.d}.pk`, hex(a.pk));
    }
    for (let k = 0; k < 3; k++) {
      const q = decodeRequest((await o.wal.createRequest({ amountLamports: SOL })).text);
      got.set(`request${k}.o`, hex(q.o));
      got.set(`request${k}.S`, hex(q.S));
      // the tag a payer puts in its record for this request, in a payment of first nullifier nf_1
      got.set(`request${k}.tag`, hex(requestTag(q.S.subarray(0, 32), nf1, 0, 0)));
    }
    await o.wal.deposit(SOL, plainSigner(w, (x) => got.set('deposit.x', hex(x))));
    // the deposit lands: its note's nullifier is public once the note is spent
    w.sim.endEpoch();
    w.setClock(w.sim.unixTs);
    await o.wal.sync();
    const note = o.wal.vault().all().find((e) => e.type === 'note');
    expect(note?.data.nf).toMatch(/^[0-9a-f]{64}$/);
    got.set('deposit.nf', note!.data.nf);
    const at: At = { nf1, rho: fromHex(note!.data.rho), idx: BigInt(note!.data.idx), g: BigInt(note!.data.g), era: BigInt(note!.data.era) };
    const classic = classicValues(words, at);
    // the link v1-code measured: the envelope primitives over the words' secret give the classic values, the nullifier
    // of a same-index note at the same position and the request tag of the same payment included
    expect(classic.get(hex(h.owner(nk, 1n, betaStatic(ms, 1))))).toBe('static1.o');
    expect(classic.get(hex(staticKeys(ms, 1).pk))).toBe('static1.pk');
    const d0 = depI(ms, 0n);
    expect(classic.get(hex(depositX(h, nk, 0n, betaI(ms, 0n), d0.psi, d0.r).x))).toBe('deposit0.x');
    expect(classic.get(hex(reqI(ms, 0n)))).toBe('request0.S');
    expect(classic.get(hex(requestTag(reqI(ms, 0n).subarray(0, 32), nf1, 0, 0)))).toBe('request0.tag');
    const d3 = depI(ms, 3n);
    expect(classic.get(hex(h.nullifier(nk, betaI(ms, 3n), at.rho, d3.psi, at.idx, at.g, at.era)))).toBe('deposit3.nf');
    await o.wal.vault().restoreTest();
    // a one-time deposit key, drawn by the core for one deposit (the page closes before its funding: it stays pending)
    w.setClock(w.clock() + 7_200);
    const bound: { index: bigint; seed: Uint8Array; address: string }[] = [];
    const oneTime: DepositSigner = {
      address: '',
      sendDeposit: async () => { throw new Error('a key source does not sign'); },
      oneTimeKeys: {
        bind: (key) => (bound.push(key), {
          address: key.address, oneTime: { index: key.index },
          sendDeposit: async () => { throw new Error('the page closed before the funding'); },
        }),
      },
    };
    await expect(o.wal.deposit(2n * SOL, oneTime)).rejects.toThrow(/page closed/);
    expect(bound).toHaveLength(1);
    got.set('signer', bound[0].address);
    expect(got.size).toBe(18);

    const legacy = legacySigners(ms);
    const same = [...got].filter(([, v]) => classic.has(v) || legacy.has(v)).map(([k, v]) => `${k}=${classic.get(v) ?? legacy.get(v)}`);
    console.log('CROSS-POOL ' + JSON.stringify({ same, checked: [...got.keys()], against: classic.size + legacy.size }));
    expect(same).toEqual([]);
    expect(bound[0].address).toBe(signerAddress(depositKeySeed(poolSecret(ms, { deployment: w.sim.deployment, config: w.sim.config }), bound[0].index)));
  }, 60_000);

  it('a one-time deposit left pending before D76 resumes with its own key; one of no key of these words is refused', async () => {
    const w = world({ params });
    const o = w.mk();
    const { words } = await o.wal.create({ mode: 'recoverable' });
    const ms = msFromWords(words);
    const closes = (bound: { address: string }[]): DepositSigner => ({
      address: '',
      sendDeposit: async () => { throw new Error('a key source does not sign'); },
      oneTimeKeys: { bind: (key) => (bound.push(key), { address: key.address, oneTime: { index: key.index }, sendDeposit: async () => { throw new Error('closed'); } }) },
    });
    const drawn: { address: string; index: bigint }[] = [];
    await expect(o.wal.deposit(SOL, closes(drawn))).rejects.toThrow('closed');
    await o.wal.vault().restoreTest();
    const [pending] = o.wal.pendingOneTime();
    expect(pending.address).toBe(drawn[0].address);
    const resume = async () => {
      const bound: { index: bigint; seed: Uint8Array; address: string }[] = [];
      const keys = { bind: (key: { index: bigint; seed: Uint8Array; address: string }) => (bound.push(key), { address: key.address, oneTime: { index: key.index }, sendDeposit: async () => 'sig' }) };
      await o.wal.resumeOneTime(pending.id, keys);
      return bound[0];
    };
    // the entry as an earlier version wrote it: the same index under the words' secret itself
    const old = signerAddress(depositKeySeed(ms, drawn[0].index));
    expect(old).not.toBe(drawn[0].address);
    await o.wal.vault().update(pending.id, { data: { address: old } });
    const k = await resume();
    expect(k.address).toBe(old);
    expect(hex(k.seed)).toBe(hex(depositKeySeed(ms, drawn[0].index)));

    // one drawn since D76 resumes under the pool's key, and an address of no key of these words is refused
    const again: { address: string; index: bigint }[] = [];
    w.setClock(w.clock() + 7_200);
    await expect(o.wal.deposit(2n * SOL, closes(again))).rejects.toThrow('closed');
    await o.wal.vault().restoreTest();
    const next = o.wal.pendingOneTime().find((p) => p.address === again[0].address)!;
    const bound: { address: string; seed: Uint8Array }[] = [];
    await o.wal.resumeOneTime(next.id, { bind: (key) => (bound.push(key), { address: key.address, oneTime: { index: key.index }, sendDeposit: async () => 'sig' }) });
    expect(bound[0].address).toBe(again[0].address);
    const stranger = fresh().toBase58();
    w.setClock(w.clock() + 7_200);
    const third: { address: string; index: bigint }[] = [];
    await expect(o.wal.deposit(3n * SOL, closes(third))).rejects.toThrow('closed');
    const last = o.wal.pendingOneTime().find((p) => p.address === third[0].address)!;
    await o.wal.vault().update(last.id, { data: { address: stranger } });
    await expect(o.wal.resumeOneTime(last.id, { bind: () => { throw new Error('never bound'); } })).rejects.toMatchObject({ code: 'deposit-key' });
  }, 60_000);

  it('a detection with two blinds for one d becomes the note of the blind that checks (the words key and the pool key)', async () => {
    const wal = makeWallet();
    const right = randomBytes(platformCsprng, 96).map((b, k) => (k % 8 === 7 ? b & 0x3f : b));
    const wrong = randomBytes(platformCsprng, 96).map((b, k) => (k % 8 === 7 ? b & 0x3f : b));
    const psi = randomBytes(platformCsprng, 64).map((b, k) => (k % 8 === 7 ? b & 0x3f : b));
    const r = randomBytes(platformCsprng, 64).map((b, k) => (k % 8 === 7 ? b & 0x3f : b));
    const rho = randomBytes(platformCsprng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b));
    const cm = h.leaf(SOL, 0n, 0n, rho, h.noteX(h.owner(wal.nk, 1n, right), psi, r), r);
    await wal.vault.writePending([{ id: 'sdet:1', type: 'static-detected', value: SOL.toString(), clear: { kind: 'never' },
      data: { v: SOL.toString(), d: '1', psi: hex(psi), r: hex(r), rho: hex(rho), cm: hex(cm), idx: '3', g: '0', era: '0', landedAt: '1800000000' } }]);
    const key = (beta: Uint8Array) => ({ d: 1, sk: new Uint8Array(0), beta });
    const hits = await scanEvents(h, wal.nk, wal.vault, [], 0n, { pool: new Uint8Array(32), keys: [key(wrong), key(right)] });
    expect(hits.map((x) => [x.kind, x.v])).toEqual([['received', SOL]]);
    expect(wal.vault.get(`note:${hex(cm)}`)?.data.beta).toBe(hex(right));
    expect(wal.vault.get('sdet:1')?.data.noteId).toBe(`note:${hex(cm)}`);
    // the other order: the blind that checks first, then one that does not
    const other = makeWallet();
    const cm2 = h.leaf(SOL, 0n, 0n, rho, h.noteX(h.owner(other.nk, 1n, right), psi, r), r);
    await other.vault.writePending([{ id: 'sdet:1', type: 'static-detected', value: SOL.toString(), clear: { kind: 'never' },
      data: { v: SOL.toString(), d: '1', psi: hex(psi), r: hex(r), rho: hex(rho), cm: hex(cm2), idx: '3', g: '0', era: '0', landedAt: '1800000000' } }]);
    const hits2 = await scanEvents(h, other.nk, other.vault, [], 0n, { pool: new Uint8Array(32), keys: [key(right), key(wrong)] });
    expect(hits2.map((x) => [x.kind, x.v])).toEqual([['received', SOL]]);
    expect(other.vault.get('sdet:1')?.data.noteId).toBe(`note:${hex(cm2)}`);
  });

  it('the words find what was made before D76 and since, on the device that made it and after a restore', async () => {
    const w = world({ params });
    const ms = newMasterSecret(platformCsprng);
    const words = wordsOf(ms);
    const nk = h.nk(deriveKeys(ms).sk);
    // made before D76 from the words' secret itself: a version 1 Styx address (d = 1), request 1, and deposit 0 (3 SOL)
    const oldBeta = betaStatic(ms, 1);
    const oldAddress = classicEncodeStatic({ d: 1, o: h.owner(nk, 1n, oldBeta), pk: staticKeys(ms, 1).pk });
    expect(Buffer.from(oldAddress, 'base64url')[0]).toBe(1);
    const oldRequest = encodeRequest({ version: LEGACY_REQUEST_VERSION, o: h.owner(nk, 0n, betaI(ms, 1n)), S: reqI(ms, 1n), amount: SOL, expiry: 0n });
    const d0 = depI(ms, 0n);
    w.sim.deposit(fresh().toBytes(), 3n * SOL + F, depositX(h, nk, 0n, betaI(ms, 0n), d0.psi, d0.r).x, fresh().toBytes());

    // the device that made them, after the upgrade: its vault keeps the old address (no pool mark)
    const dev = w.mk();
    await dev.wal.create({ mode: 'recoverable', ms });
    await dev.wal.vault().writePending([{ id: 'static:1', type: 'static', value: '0', clear: { kind: 'never' }, data: { d: '1', beta: hex(oldBeta), o: hex(h.owner(nk, 1n, oldBeta)) } }]);
    expect(dev.wal.isCurrentStatic(oldAddress)).toBe(false);
    // the same address in the envelope bytes (F7) is still of the earlier keys
    expect(dev.wal.isCurrentStatic(encodeStatic(decodeStatic(oldAddress)))).toBe(false);
    const newAddress = (await dev.wal.staticAddress()).text;
    expect(decodeStatic(newAddress).d).toBe(2);
    expect(dev.wal.isCurrentStatic(newAddress)).toBe(true);
    expect(dev.wal.vault().get('static:2')?.data).toMatchObject({ keys: 'pool', pool: hex(w.sim.config) });
    expect(dev.wal.isCurrentStatic(encodeStatic({ ...decodeStatic(newAddress), d: 2, o: decodeStatic(oldAddress).o }))).toBe(false);
    // an address made under the config of another era (the config is a PDA of the era): its entry names that config
    const otherConfig = new Uint8Array(32).fill(11);
    const eraSecret = poolSecret(ms, { deployment: w.sim.deployment, config: otherConfig });
    const eraBeta = betaStatic(eraSecret, 3);
    const eraO = h.owner(nk, 3n, eraBeta);
    await dev.wal.vault().writePending([{ id: 'static:3', type: 'static', value: '0', clear: { kind: 'never' }, data: { d: '3', beta: hex(eraBeta), o: hex(eraO), keys: 'pool', pool: hex(otherConfig) } }]);
    const eraAddress = encodeStatic({ d: 3, o: eraO, pk: staticKeys(eraSecret, 3).pk });
    expect(dev.wal.isCurrentStatic(eraAddress)).toBe(true);
    // and a deposit since D76 (4 SOL)
    await dev.wal.deposit(4n * SOL, plainSigner(w));

    // four payers: 2 SOL to the old address, 1 SOL to the old request, 5 SOL to the new address, 10 SOL to the other era's
    const payers = [w.mk(), w.mk(), w.mk(), w.mk()];
    const faces = [2n * SOL, SOL, 5n * SOL, 10n * SOL];
    for (const [k, p] of payers.entries()) {
      await p.wal.create();
      await p.wal.deposit(faces[k], plainSigner(w));
    }
    for (let i = 0; i < 25; i++) w.sim.deposit(fresh().toBytes(), SOL + F, new Uint8Array(32).fill((i % 30) + 1), fresh().toBytes());
    const checkpoint = async () => {
      w.sim.endEpoch();
      w.setClock(w.sim.unixTs);
      for (const p of payers) await p.wal.sync();
      await dev.wal.sync();
    };
    await checkpoint();
    const pay = async (k: number, to: { kind: 'static' | 'request'; text: string }) => {
      const p = payers[k].wal;
      await p.vault().restoreTest();
      const plan = p.planPayment({ to, amountLamports: faces[k] });
      if (plan.guard.verdict !== 'send') console.log('HOLD ' + k + ' ' + JSON.stringify(plan.guard, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
      const j = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
      const pp = await p.prepare(plan).catch((e) => { console.log('HELD ' + k + ' ' + j((e as { verdict?: unknown }).verdict) + ' plan ' + j(plan.guard)); throw e; });
      await p.send(pp, { waitLandingMs: 15_000 });
    };
    // each payment moves the pool: the next payer needs a checkpoint confirmed after it
    await pay(0, { kind: 'static', text: oldAddress });
    await checkpoint();
    await pay(1, { kind: 'request', text: oldRequest });
    await checkpoint();
    await pay(2, { kind: 'static', text: newAddress });
    await checkpoint();
    await pay(3, { kind: 'static', text: eraAddress });
    await checkpoint();
    const facesOf = (x: typeof dev) => (x.wal.balance().v2.envelopes ?? []).map((e) => e.faceSol).sort((a, b) => a - b);
    expect(facesOf(dev)).toEqual([1, 2, 3, 4, 5, 10]);

    // a new device, the words only
    const back = w.mk();
    await back.wal.restore({ words, mode: 'recoverable' });
    // its backups brought back an address of the earlier keys at d = 2: the pool's own d = 2 is still scanned
    const oldBeta2 = betaStatic(ms, 2);
    await back.wal.vault().writePending([{ id: 'static:2', type: 'static', value: '0', clear: { kind: 'never' }, data: { d: '2', beta: hex(oldBeta2), o: hex(h.owner(nk, 2n, oldBeta2)) } }]);
    await back.wal.sync();
    // the other era's address is found from its backed-up entry only: the words alone scan this pool's secret and the
    // words' own (an era change must add the earlier configs to the restore scan)
    expect(facesOf(back)).toEqual([1, 2, 3, 4, 5]);
    // the restored wallet hands out pool keys only
    await back.wal.vault().restoreTest();
    const a = decodeStatic((await back.wal.staticAddress()).text);
    expect(hex(a.pk)).toBe(hex(staticKeys(poolSecret(ms, { deployment: w.sim.deployment, config: w.sim.config }), a.d).pk));
  }, 240_000);
});
