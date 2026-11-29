import { Keypair, SystemProgram } from '@solana/web3.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import bs58 from 'bs58';
import { expect, it } from 'vitest';
import { pdas } from '../../src/chain/ix.js';
import { poolLogsOf } from '../../src/chain/logs.js';
import { EXIT_CROWD_MIN, EXIT_CROWD_SPREAD, GUARD_THRESHOLD } from '../../src/constants.js';
import { concat, fromHex, toHex, u32le, u64le, utf8 } from '../../src/felt.js';
import { newMasterSecret } from '../../src/keys.js';
import { KEM_BYTES, TAG_BYTES } from '../../src/records.js';
import { platformCsprng } from '../../src/rng.js';
import { openStaticRecord, staticKeys } from '../../src/staticAddr.js';
import { fund, makeWallet, type Hooks } from './wallets.js';
import { ERA, startWorld, type World } from './world.js';

const SOL = 1_000_000_000n;

function publicFields(tx: World['shim']['landed'][number]): Buffer[] {
  if (!tx.ixs?.length) throw new Error('Missing compiled transaction instructions in local receipt');
  return [
    Buffer.from(bs58.decode(tx.sig)), ...tx.keys.map(key => Buffer.from(bs58.decode(key))),
    ...tx.ixs.map(ix => Buffer.from(ix.d, 'base64')), ...tx.logs.map(line => Buffer.from(line)),
    ...tx.logs.filter(line => line.startsWith('Program data: ')).flatMap(line =>
      line.slice('Program data: '.length).split(' ').map(field => Buffer.from(field, 'base64'))),
  ];
}

function containsIdentifier(fields: Buffer[], identifier: Uint8Array): boolean {
  const bytes = Buffer.from(identifier);
  const forms = [bytes, Buffer.from(bs58.encode(bytes)), Buffer.from(bytes.toString('hex')), Buffer.from(bytes.toString('base64'))];
  return fields.some(field => forms.some(form => field.includes(form)));
}

it('distinguishes an internal 1 SOL payment from the public withdrawal and its next transfer', async () => {
  const world = await startWorld({ alt: true, claims: true, fixedEnvelopes: true, tvl: 200n * SOL, svc: { requireEnvelopeProfile: true } });
  try {
    async function deposit(hooks?: Hooks) {
      const wallet = makeWallet(world, hooks);
      await wallet.create();
      const source = await fund(world, 3_000_000_000);
      const payer = Keypair.generate();
      const fundingSignature = await world.sendWire([SystemProgram.transfer({ fromPubkey: source.publicKey, toPubkey: payer.publicKey, lamports: 2n * SOL })], [source]);
      await world.warp(8);
      const signature = await wallet.deposit(SOL, {
        address: payer.publicKey.toBase58(), funders: async () => [source.publicKey.toBase58()],
        sendDeposit: (door, x, fee) => world.depositAs(payer, door, x, fee),
      });
      return { wallet, source: source.publicKey, fundingSignature, payer: payer.publicKey.toBase58(), signature };
    }
    async function observe(wallet: ReturnType<typeof makeWallet>) {
      await world.checkpoint();
      await world.checkpoint();
      await world.checkpoint();
      await wallet.sync();
    }
    function settlement(nf: Uint8Array) {
      const tx = world.shim.landed.find(t => t.ok && poolLogsOf(t.logs).some(log => log.kind === 'vjs' && toHex(log.nf1) === toHex(nf)));
      if (!tx) throw new Error('No successful settlement in the local ledger');
      return tx;
    }
    const submitted: Buffer[] = [];
    const sender = await deposit({ onRelay(body) { submitted.push(Buffer.from(body)); return true; } });
    const depositReceipt = world.shim.landed.find(tx => tx.ok && tx.sig === sender.signature);
    if (!depositReceipt) throw new Error('No public receipt for the sender deposit');
    expect(depositReceipt.keys[0]).toBe(sender.payer);
    expect(depositReceipt.postBalances?.length, 'rebuild the LiteSVM bridge to obtain ledger balance metadata').toBe(depositReceipt.keys.length);
    const receiver = makeWallet(world);
    const receiverSecret = newMasterSecret(platformCsprng);
    await receiver.create({ ms: receiverSecret });
    const staticAddress = await receiver.staticAddress();
    const exitAddress = Keypair.generate();
    const finalAddress = Keypair.generate().publicKey;
    // All participants and SOL exist only in LiteSVM. Enough subsequent real deposits and exits
    // must land for the normal wallet and relayer guards, including the last background spender.
    const backgrounds = [];
    for (let i = 0; i < EXIT_CROWD_MIN + EXIT_CROWD_SPREAD; i++) backgrounds.push(await deposit());
    for (let i = 0; i < GUARD_THRESHOLD; i++) await deposit();
    await observe(sender.wallet);
    await sender.wallet.vault().restoreTest();
    const payment = sender.wallet.planPayment({ to: {kind: 'static', text: staticAddress.text}, amountLamports: SOL });
    expect(payment.guard.verdict).toBe('send');
    const start = world.shim.landed.length;
    const paid = await sender.wallet.send(await sender.wallet.prepare(payment), { waitLandingMs: 120_000 });
    const paymentReceipts = world.shim.landed.slice(start);
    await observe(receiver);
    expect(receiver.balance().v2.ready).toBe(SOL);
    const internal = settlement(paid.nf1);
    expect(paymentReceipts).toContain(internal);
    expect(paymentReceipts.some(tx => tx !== internal && tx.ok)).toBe(true);
    expect(internal.keys).not.toContain(sender.payer);
    expect(internal.keys).not.toContain(exitAddress.publicKey.toBase58());
    const depositLog = poolLogsOf(depositReceipt.logs).find(log => log.kind === 'deposit');
    if (!depositLog || depositLog.kind !== 'deposit') throw new Error('Missing public deposit event');
    const funding = world.shim.landed.find(tx => tx.ok && tx.sig === sender.fundingSignature);
    if (!funding) throw new Error('Missing funding receipt');
    expect(funding.keys).toEqual(expect.arrayContaining([sender.source.toBase58(), sender.payer]));
    const identifiers = [
      { name: 'funding wallet', bytes: sender.source.toBytes(), receipt: funding },
      { name: 'deposit payer', bytes: bs58.decode(sender.payer), receipt: depositReceipt },
      { name: 'deposit signature', bytes: bs58.decode(sender.signature), receipt: depositReceipt },
      { name: 'public deposit X', bytes: depositLog.x, receipt: depositReceipt },
      { name: 'deposit commitment', bytes: depositLog.leaf, receipt: depositReceipt },
    ];
    const mirrorPayment = receiver.replica.events.find(ev => ev.kind === 'vjs' && toHex(ev.log.nf1) === toHex(paid.nf1));
    if (mirrorPayment?.kind !== 'vjs') throw new Error('Payment not read by receiver');
    const owned = receiver.vault().all().filter(e => e.type === 'note' && e.data.received === '1');
    expect(owned).toHaveLength(1);
    const note = owned[0].data;
    const outputs = [mirrorPayment.log.cm1, mirrorPayment.log.cm2];
    const j = outputs.findIndex(cm => toHex(cm) === note.cm);
    expect(j).toBe(0); // The direct payment takes output 0; the recipient can identify this settlement.
    expect(note.rho === toHex(paid.nf1) && note.rho === toHex(mirrorPayment.log.nf1)).toBe(true);
    expect(outputs.map(toHex)).not.toContain(toHex(depositLog.leaf));
    const record = mirrorPayment.meta.records[j];
    const context = { nf1: paid.nf1, j, cm: outputs[j], pool: pdas.config(ERA).toBytes() };
    const { sk } = staticKeys(receiverSecret, staticAddress.d);
    const decoded = openStaticRecord(record, sk, context);
    if (!decoded) throw new Error('Receiver could not open its X-Wing record');
    expect(decoded.v).toBe(SOL);
    expect(decoded.d).toBe(staticAddress.d);
    expect(note.v).toBe(SOL.toString());
    expect(note.d).toBe(String(decoded.d));
    expect(note.psi === toHex(decoded.psi) && note.r === toHex(decoded.r)).toBe(true);
    // Inspect the entire authenticated plaintext, including the memo that openStaticRecord omits.
    const ss = ml_kem768_x25519.decapsulate(record.subarray(TAG_BYTES, TAG_BYTES + KEM_BYTES), sk);
    const key = hkdf(sha256, ss, context.pool, concat(utf8('P01/v2/rec'), context.cm, Uint8Array.of(j)), 32);
    const plaintext = chacha20poly1305(key, new Uint8Array(12)).decrypt(record.subarray(TAG_BYTES + KEM_BYTES));
    const expected = concat(Uint8Array.of(1), u64le(SOL), u32le(staticAddress.d), fromHex(note.psi), fromHex(note.r), new Uint8Array(51));
    expect(plaintext.byteLength).toBe(192);
    expect(Buffer.from(plaintext).equals(expected), 'authenticated fields and 51 reserved zero bytes').toBe(true);
    const receivedFields = [Buffer.from(record), Buffer.from(plaintext), Buffer.from(JSON.stringify(owned[0])),
      ...Object.values(note).filter(v => /^(?:[0-9a-f]{2}){32,}$/.test(v)).map(v => Buffer.from(v, 'hex'))];
    const publicPayment = paymentReceipts.flatMap(publicFields);
    expect(submitted.some(body => body.includes(Buffer.from(record)) && body.includes(Buffer.from(paid.nf1)))).toBe(true);
    expect(containsIdentifier(publicPayment, paid.nf1)).toBe(true);
    for (const { name, bytes, receipt } of identifiers) {
      expect(containsIdentifier(publicFields(receipt), bytes), name + ' visible in its source receipt').toBe(true);
      expect(containsIdentifier(publicPayment, bytes), name + ' in payment transactions').toBe(false);
      expect(containsIdentifier(submitted, bytes), name + ' in contiguous relayer submissions').toBe(false);
      expect(containsIdentifier(receivedFields, bytes), name + ' in received note').toBe(false);
    }
    // An observer given the public deposit size can filter the public receipts by size and time.
    // This measures just that filter, on deliberately uniform synthetic traffic.
    const candidates = new Set(world.shim.landed.filter(tx => tx.ok && tx.slot < internal.slot &&
      poolLogsOf(tx.logs).some(log => log.kind === 'deposit' && log.door === depositLog.door)).map(tx => tx.keys[0]));
    expect(candidates.has(sender.payer)).toBe(true);
    expect(candidates.size).toBe(1 + backgrounds.length + GUARD_THRESHOLD);
    const exitPlan = () => receiver.planPayment({ to: {kind: 'address', address: exitAddress.publicKey.toBase58()}, amountLamports: SOL / 2n });
    expect(exitPlan().guard.reasons).toContainEqual(expect.objectContaining({code: 'exit-crowd', blocking: true}));
    for (const background of backgrounds) {
      if (exitPlan().guard.verdict === 'send') break;
      await background.wallet.sync();
      await background.wallet.vault().restoreTest();
      const plan = background.wallet.planPayment({ to: {kind: 'address', address: Keypair.generate().publicKey.toBase58()}, amountLamports: SOL / 2n });
      expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
      await background.wallet.send(await background.wallet.prepare(plan), { waitLandingMs: 120_000 });
      await observe(receiver);
    }
    const plan = exitPlan();
    expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
    await receiver.vault().restoreTest();
    const withdrawn = await receiver.send(await receiver.prepare(plan), { waitLandingMs: 120_000 });
    const withdrawal = settlement(withdrawn.nf1);
    expect(withdrawal.keys).toContain(exitAddress.publicKey.toBase58());
    expect(withdrawal.keys).not.toContain(sender.payer);
    expect((await world.bridge.get(exitAddress.publicKey))?.lamports).toBe(Number(SOL / 2n));
    const forwarded = 490_000_000n;
    const sig = await world.sendWire([SystemProgram.transfer({ fromPubkey: exitAddress.publicKey, toPubkey: finalAddress, lamports: forwarded })], [exitAddress]);
    const publicTransfer = world.shim.landed.find(t => t.sig === sig && t.ok);
    if (!publicTransfer) throw new Error('Missing public forwarding transaction');
    expect(publicTransfer.keys).toEqual(expect.arrayContaining([exitAddress.publicKey.toBase58(), finalAddress.toBase58()]));
    const exitReceiptFields = publicFields(withdrawal);
    const transferReceiptFields = publicFields(publicTransfer);
    expect(containsIdentifier(exitReceiptFields, exitAddress.publicKey.toBytes())).toBe(true);
    expect(containsIdentifier(transferReceiptFields, exitAddress.publicKey.toBytes())).toBe(true);
    expect(containsIdentifier(transferReceiptFields, finalAddress.toBytes())).toBe(true);
    for (const { name, bytes } of identifiers) {
      expect(containsIdentifier(exitReceiptFields, bytes), name + ' in withdrawal').toBe(false);
      expect(containsIdentifier(transferReceiptFields, bytes), name + ' in public transfer').toBe(false);
    }
    expect((await world.bridge.get(finalAddress))?.lamports).toBe(Number(forwarded));
  } finally {
    await world.close();
  }
}, 600_000);
