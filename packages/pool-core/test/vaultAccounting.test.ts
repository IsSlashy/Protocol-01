/**
 * Production 2026-10-07 (phase 1c browser proof): a download-medium wallet holding 1.0395 SOL showed "12.079 SOL ...
 * not in a checked backup", and one 10 SOL request blocked the next one. backupState summed every entry's value: a
 * request's asked amount (the vault says a request opens 0), and a landed deposit twice (its deposit entry and its
 * note). Only what a lost device would lose counts: unspent notes, deposits and migrations not landed yet.
 */
import { describe, expect, it } from 'vitest';
import { MemoryStore, Vault, type BackupMedium } from '../src/vault.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

const SOL = 1_000_000_000n;
/** a medium the page cannot read back (a download) */
const download: BackupMedium = { id: 'local', kind: 'local', write: async () => {}, read: async () => null } as unknown as BackupMedium;

describe('the unbacked value is what a lost device would lose', () => {
  it('a request holds nothing until paid; a landed deposit counts once, by its note; a spent note counts nothing', async () => {
    const v = new Vault(new MemoryStore(), [download], randomBytes(platformCsprng, 32), platformCsprng, 'everlasting');
    await v.writePending([{ id: 'req:1', type: 'request', value: (10n * SOL).toString(), clear: { kind: 'until-paid' }, data: { amount: (10n * SOL).toString() } }]);
    expect(v.backupState()).toMatchObject({ unbackedLamports: 0n, blockNewNotes: false });
    await v.writePending([{ id: 'dep:a', type: 'deposit', value: '990000000', clear: { kind: 'never' }, data: {} }]);
    expect(v.backupState().unbackedLamports).toBe(990_000_000n);
    await v.writePending([{ id: 'note:a', type: 'note', value: '990000000', clear: { kind: 'never' }, data: {} }]);
    await v.update('dep:a', { data: { noteId: 'note:a' } });
    expect(v.backupState().unbackedLamports).toBe(990_000_000n);
    await v.update('note:a', { data: { spent: '1' } });
    expect(v.backupState().unbackedLamports).toBe(0n);
  });

  it('still blocks new notes over 1 SOL of real value', async () => {
    const v = new Vault(new MemoryStore(), [download], randomBytes(platformCsprng, 32), platformCsprng, 'everlasting');
    await v.writePending([{ id: 'note:b', type: 'note', value: (2n * SOL).toString(), clear: { kind: 'never' }, data: {} }]);
    expect(v.backupState().blockNewNotes).toBe(true);
  });
});
