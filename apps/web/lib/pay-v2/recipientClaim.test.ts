import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import {
  decodeClaimLink,
  encodeClaimLink,
  newLinkKey,
} from '../../../../packages/pool-core/src/claim';
import { clearPoolState, handlePoolRequest, setPoolSeed } from '../privacy/worker/poolHandlers';
import { encryptNote } from '../privacy/pool/noteCrypto';
import { claimLinkFromFragment, claimShareUrl, readClaimLink } from './claimLink';
import { isRecipientClaimAddress, isRecipientClaimFragment, sealRecipientClaim } from './recipientClaim';

function settlementClaim(): string {
  return encodeClaimLink({
    v: 5_000_000_000n,
    tExp: 600_000n,
    psi: randomBytes(64),
    r: randomBytes(64),
    oRef: randomBytes(32),
    cm: randomBytes(32),
    rho: randomBytes(32),
    ...newLinkKey(randomBytes),
  });
}

afterEach(clearPoolState);

it('preflights the canonical address and both public keys before any payment is created', async () => {
  setPoolSeed('receiver', randomBytes(64));
  const { address } = await handlePoolRequest({ kind: 'poolNoteAddress', meta: 'receiver' });
  expect(isRecipientClaimAddress(address)).toBe(true);
  expect(isRecipientClaimAddress(address + '\n')).toBe(false);
  const raw = Buffer.from(address.slice(6), 'base64');
  const invalidX = Buffer.from(raw);
  invalidX.fill(0, 0, 32);
  const invalidKem = Buffer.from(raw);
  invalidKem.fill(255, 32, 35);
  for (const bytes of [invalidX, invalidKem]) {
    const invalid = 'p01pq:' + bytes.toString('base64');
    expect(isRecipientClaimAddress(invalid)).toBe(false);
    expect(() => sealRecipientClaim(settlementClaim(), invalid)).toThrow('Invalid recipient address');
  }
});

it('hands the original settlement claim to the intended V1 identity through a URL fragment', async () => {
  const signature = randomBytes(64);
  setPoolSeed('receiver', signature);
  setPoolSeed('observer', randomBytes(64));
  const { address } = await handlePoolRequest({ kind: 'poolNoteAddress', meta: 'receiver' });
  const claim = settlementClaim();
  const sealed = sealRecipientClaim(claim, address);
  const url = new URL(claimShareUrl(sealed, 'https://styx.example'));
  expect(url.pathname + url.search).toBe('/claim');
  expect(url.href).not.toContain(claim);
  expect(url.href).not.toContain(address);
  expect(sealRecipientClaim(claim, address)).not.toBe(sealed);
  const fragment = claimLinkFromFragment(url.hash)!;
  expect(isRecipientClaimFragment(fragment)).toBe(true);
  expect(readClaimLink(fragment)).toBeNull();
  const open = (meta: string, f = fragment) =>
    handlePoolRequest({ kind: 'openRecipientClaim', meta, fragment: f });
  const { claimText } = await open('receiver');
  expect(claimText).toBe(claim);
  expect(decodeClaimLink(claimText)).toEqual(decodeClaimLink(claim));
  await expect(open('observer')).rejects.toThrow('could not be opened');
  // A wallet that later adopts a passphrase still has the key for its older address.
  setPoolSeed('receiver', signature, 'independent seed derivation test');
  expect((await open('receiver')).claimText).toBe(claim);
  await expect(open('receiver', sealed.slice(0, -12))).rejects.toThrow('could not be opened');
});

it('rejects unsupported plaintext and malformed addresses without returning a bearer link', async () => {
  setPoolSeed('receiver', randomBytes(64));
  const { address } = await handlePoolRequest({ kind: 'poolNoteAddress', meta: 'receiver' });
  const claim = settlementClaim();
  expect(() => sealRecipientClaim('not a claim', address)).toThrow('Invalid settlement claim');
  expect(() => sealRecipientClaim(claim, 'not an address')).toThrow();
  const other = encryptNote(
    address,
    new TextEncoder().encode('a different type of encrypted record')
  );
  for (const fragment of [claim, 'styx-sealed-claim:' + other]) {
    await expect(
      handlePoolRequest({ kind: 'openRecipientClaim', meta: 'receiver', fragment })
    ).rejects.toThrow('could not be opened');
  }
});
