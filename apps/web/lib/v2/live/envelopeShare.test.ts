import { expect, it } from 'vitest';
import { DEFAULT_POOL_PARAMS, type StyxWallet } from '@protocol-01/pool-core';
import { sealedRecords } from '@protocol-01/pool-core/easy';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '@protocol-01/pool-core/fixed-envelope';
import { createNoteEncryptionAddress } from '@/lib/privacy/pool/noteCrypto';
import { sealRecipientClaim } from '@/lib/pay-v2/recipientClaim';
import { liveWallet } from './adapter';
import { memoryRawStore } from './idbStore';

it('restores only the recipient ciphertext from wallet-protected records and suppresses bearer shares', async () => {
  const params = { ...DEFAULT_POOL_PARAMS, claimsOn: true, C_note: ENVELOPE_NOTE_CAP, doors: ENVELOPE_FUNDING_DOORS };
  const store = memoryRawStore();
  const data = Buffer.alloc(273, 7);
  data[0] = 2;
  const native = 'styx-claim:' + data.toString('base64url');
  const recipient = createNoteEncryptionAddress(new Uint8Array(32).fill(33));
  const sealed = sealRecipientClaim(native, recipient);
  const core = {
    on: () => () => {}, poolParams: () => params,
    claimRefunds: () => [{ id: 'refund-1', link: native, lamports: 1n, tExp: 90n, claimed: false }],
  } as unknown as StyxWallet;
  const key = new Uint8Array(32).fill(63);
  const open = async (protectedStore: boolean) => (await liveWallet({
    core, chainParams: params, medium: {} as never, store, records: protectedStore ? sealedRecords(store, key) : undefined,
    links: { put: () => { throw new Error('Unexpected publication'); } } as never,
    plug: { core, on: () => () => {}, sync: async () => {}, syncState: () => ({}) } as never,
  })).view();
  const w = await open(true);
  expect(w.claimRefunds!()[0]).toMatchObject({ link: null, recipientEnvelope: true });
  expect(await w.shortLink!('claim', native)).toBeNull();
  await expect(w.saveEnvelopeShare!(native, native)).rejects.toThrow();
  await w.saveEnvelopeShare!(native, sealed);
  const resumed = await open(true);
  expect(await resumed.loadEnvelopeShare!('refund-1')).toBe(sealed);
  expect(await resumed.loadEnvelopeShare!('another')).toBeNull();
  const scheduled = { to: { kind: 'claim' as const }, amountLamports: '1000650000', envelope: { faceSol: 1, recipient } };
  await w.scheduleStore.save(scheduled);
  expect(await resumed.scheduleStore.load()).toEqual(scheduled);
  const unprotected = await open(false);
  await expect(unprotected.saveEnvelopeShare!(native, sealed)).rejects.toThrow();
  await expect(unprotected.scheduleStore.save(scheduled)).rejects.toThrow();
  for (const record of await store.keys()) {
    const bytes = await store.get(record);
    const storedText = bytes && new TextDecoder().decode(bytes);
    if (storedText) for (const secret of [native, recipient, sealed]) expect(storedText).not.toContain(secret);
  }
});
