/**
 * WP10 devnet finding (run-live-3e, 2026-10-05): after a restart the payee's claim was refused with "back up the
 * wallet before adding new notes" although its backup on disk held every note: the restore test checked an
 * in-memory record of what was written this session, empty after a restart, instead of the backup it read back.
 */
import { describe, expect, it } from 'vitest';
import { MemoryMedium, MemoryStore, Vault } from '../src/vault.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

describe('vault restore test after a restart', () => {
  it('the notes found in the backup read back count as backed: more than 1 SOL does not block new notes', async () => {
    const store = new MemoryStore();
    const usb = new MemoryMedium('usb');
    const bk = randomBytes(platformCsprng, 32);
    const v1 = new Vault(store, [usb], bk, platformCsprng, 'everlasting');
    await v1.load();
    await v1.writePending([
      { id: 'note:a', type: 'note', value: '800000000', clear: { kind: 'never' }, data: {} },
      { id: 'note:b', type: 'note', value: '700000000', clear: { kind: 'never' }, data: {} },
    ]);
    await v1.restoreTest();
    expect(v1.backupState().blockNewNotes).toBe(false);
    // the app restarts: same storage, same medium
    const v2 = new Vault(store, [usb], bk, platformCsprng, 'everlasting');
    await v2.load();
    const r = await v2.restoreTest();
    expect(r).toEqual([{ medium: 'usb', ok: true }]);
    expect(v2.backupState().unbackedLamports).toBe(0n);
    expect(v2.backupState().blockNewNotes).toBe(false);
  });

  it('a backup that lacks a note does not pass: that note stays unbacked', async () => {
    const store = new MemoryStore();
    const usb = new MemoryMedium('usb');
    const bk = randomBytes(platformCsprng, 32);
    const v1 = new Vault(store, [usb], bk, platformCsprng, 'everlasting');
    await v1.load();
    await v1.writePending([{ id: 'note:a', type: 'note', value: '800000000', clear: { kind: 'never' }, data: {} }]);
    const old = await usb.read();
    await v1.writePending([{ id: 'note:b', type: 'note', value: '700000000', clear: { kind: 'never' }, data: {} }]);
    await usb.write(old!); // the medium holds an older copy without note:b
    const v2 = new Vault(store, [usb], bk, platformCsprng, 'everlasting');
    await v2.load();
    expect(await v2.restoreTest()).toEqual([{ medium: 'usb', ok: false }]);
    expect(v2.backupState().unbackedLamports).toBe(1_500_000_000n);
    expect(v2.backupState().blockNewNotes).toBe(true);
  });

  // verify:wp10:r3 V12-V14: a backup holding a stale or corrupt copy of a note must not count as backing it
  for (const [what, patch, lamports] of [
    ['value', { value: '900000000' }, 900_000_000n],
    ['status', { status: 'confirmed' as const }, 800_000_000n],
    ['data', { data: { secret: 'ff01' } }, 800_000_000n],
  ] as const) {
    it(`a backup whose copy of the note differs in ${what} does not pass: that note stays unbacked`, async () => {
      const store = new MemoryStore();
      const usb = new MemoryMedium('usb');
      const bk = randomBytes(platformCsprng, 32);
      const v1 = new Vault(store, [usb], bk, platformCsprng, 'everlasting');
      await v1.load();
      await v1.writePending([{ id: 'note:a', type: 'note', value: '800000000', clear: { kind: 'never' }, data: { secret: '00aa' } }]);
      const old = await usb.read();
      await v1.update('note:a', patch);
      await usb.write(old!); // the medium holds the copy from before the change
      const v2 = new Vault(store, [usb], bk, platformCsprng, 'everlasting');
      await v2.load();
      expect(v2.get('note:a')).toMatchObject(patch);
      expect(await v2.restoreTest()).toEqual([{ medium: 'usb', ok: false }]);
      expect(v2.backupState().unbackedLamports).toBe(lamports);
    });
  }
});
