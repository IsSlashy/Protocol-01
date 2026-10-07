import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { errorKey } from '@/lib/pay-v2/errors';
import { chosenMedium } from '@/lib/v2/live/backupMedia';
import { liveWallet } from '@/lib/v2/live/adapter';
import type { RawStore } from '@/lib/v2/live/idbStore';
import { MemoryStore, Vault } from '../../../../packages/pool-core/src/vault';
import { platformCsprng, randomBytes } from '../../../../packages/pool-core/src/rng';

/**
 * Phase 1c (founder, production 2026-10-07 12:20): with an everlasting wallet on the download medium, every request and
 * every scheduled send failed with the screen's generic line. The core refused them with PlanError 'backup' (more than
 * 1 SOL not in a checked backup), a code the screens did not know. A downloaded file can never be read back by the
 * page, so its restore test could never pass and the block could never lift; and the restore test's result lived in
 * memory, so a reload put a file-medium wallet back under the block too.
 */

function rawStore(): RawStore {
  const m = new Map<string, unknown>();
  return {
    getAny: async (k) => m.get(k),
    putAny: async (k, v) => void m.set(k, v),
    get: async (k) => (m.get(k) instanceof Uint8Array ? (m.get(k) as Uint8Array) : undefined),
    put: async (k, v) => void m.set(k, v.slice()),
    delete: async (k) => void m.delete(k),
    keys: async () => [...m.keys()],
  };
}

/** a document whose downloads are kept (the files the user saves) */
function downloads() {
  const files: Uint8Array[] = [];
  const blobs = new Map<string, Blob>();
  let n = 0;
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: (b: Blob) => {
      const u = `blob:${n++}`;
      blobs.set(u, b);
      return u;
    },
    revokeObjectURL: () => {},
  }));
  const doc = {
    createElement: () => {
      const a = {
        href: '', download: '', remove: () => {},
        click: () => {
          const reader = new FileReader();
          reader.onload = () => files.push(new Uint8Array(reader.result as ArrayBuffer));
          reader.readAsArrayBuffer(blobs.get(a.href)!);
        },
      };
      return a;
    },
    body: { appendChild: () => {} },
  };
  return { files, win: { document: doc } };
}

const flush = () => new Promise((r) => setTimeout(r, 20));
afterEach(() => vi.unstubAllGlobals());

describe('every refusal code of the core has its plain line (phase 1c)', () => {
  it('each PlanError code thrown in pool-core maps to its own line, in EN and FR', () => {
    const root = path.resolve(__dirname, '../../../../packages/pool-core/src');
    const codes = new Set<string>();
    const walk = (d: string) => {
      for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        if (fs.statSync(p).isDirectory()) walk(p);
        else if (f.endsWith('.ts')) for (const m of fs.readFileSync(p, 'utf8').matchAll(/new PlanError\('([a-z0-9-]+)'/g)) codes.add(m[1]);
      }
    };
    walk(root);
    expect(codes.has('backup')).toBe(true);
    for (const code of codes) {
      const key = errorKey(Object.assign(new Error('x'), { code }), 'generic');
      expect(key, code).not.toBe('v2.errors.generic');
      const k = key.replace('v2.errors.', '');
      expect((en.v2.errors as Record<string, string>)[k], code).toBeTruthy();
      expect((fr.v2.errors as Record<string, string>)[k], code).toBeTruthy();
    }
  });
});

describe('the download medium: a fresh backup is checked by picking the saved file back (phase 1c)', () => {
  it('blocked over 1 SOL until the latest file is picked back; an older file does not lift it; a reload needs the check again', async () => {
    const d = downloads();
    const store = new MemoryStore();
    const medium = chosenMedium(rawStore(), d.win as never);
    await medium.choose('download');
    const bk = randomBytes(platformCsprng, 32);
    const vault = new Vault(store, [medium], bk, platformCsprng, 'everlasting');
    await vault.writePending([{ id: 'note:a', type: 'note', value: '600000000', clear: { kind: 'never' }, data: {} }]);
    await flush();
    const older = d.files[d.files.length - 1];
    await vault.writePending([{ id: 'note:b', type: 'note', value: '900000000', clear: { kind: 'never' }, data: {} }]);
    await flush();
    const latest = d.files[d.files.length - 1];
    expect(vault.backupState().blockNewNotes).toBe(true);
    medium.readBack(older);
    await vault.restoreTest();
    expect(vault.backupState().blockNewNotes).toBe(true);
    medium.readBack(latest);
    await vault.restoreTest();
    expect(vault.backupState()).toMatchObject({ blockNewNotes: false, unbackedLamports: 0n });
    // a reload: the check lives in memory, the file has to be picked again
    const reloaded = new Vault(store, [medium], bk, platformCsprng, 'everlasting');
    await reloaded.load();
    expect(reloaded.backupState().blockNewNotes).toBe(true);
  });
});

describe('the adapter: a fresh backup, its check, and the check at unlock (phase 1c)', () => {
  function fakeCore() {
    const vault = { writePending: vi.fn(async () => {}), restoreTest: vi.fn(async () => [{ medium: 'local', ok: true }]) };
    return {
      on: () => () => {},
      unlock: vi.fn(async () => {}),
      vault: () => vault,
      staticAddress: vi.fn(async () => ({ d: 1, text: 'styx-static' })),
      sync: vi.fn(async () => {}),
      replica: { nextEpoch: 0n },
      poolParams: () => { throw new Error('locked'); },
      v: vault,
    };
  }
  function medium(target: 'file' | 'download') {
    let picked: Uint8Array | null = null;
    return {
      id: 'local', kind: 'local', target: () => target, offers: () => [], choose: async () => {}, resume: async () => true,
      write: async () => {}, read: async () => picked, readBack: vi.fn((b: Uint8Array) => void (picked = b)),
    };
  }
  const locked = () => {
    const s = rawStore();
    void s.put('wallet:ms', new Uint8Array(32).fill(7));
    void s.putAny('v2:backup-target', 'file');
    return s;
  };

  it('unlock runs the restore test, so a file-medium wallet is not blocked after a reload', async () => {
    const core = fakeCore();
    const live = await liveWallet({ core: core as never, chainParams: null, medium: medium('file') as never, store: locked() });
    await live.setup.unlock();
    expect(core.v.restoreTest).toHaveBeenCalled();
  });

  it('a fresh backup writes the vault to the medium; the check reads the picked file back (download) and reports it', async () => {
    const core = fakeCore();
    const m = medium('download');
    const live = await liveWallet({ core: core as never, chainParams: null, medium: m as never, store: locked() });
    await live.setup.unlock();
    expect(live.setup.backupMedium!()).toBe('download');
    await live.setup.saveFreshBackup!();
    expect(core.v.writePending).toHaveBeenCalledWith([]);
    const file = new Uint8Array([1, 2, 3]);
    expect(await live.setup.checkBackup!(file)).toBe(true);
    expect(m.readBack).toHaveBeenCalledWith(file);
    core.v.restoreTest.mockResolvedValueOnce([{ medium: 'local', ok: false }]);
    expect(await live.setup.checkBackup!(file)).toBe(false);
  });
});
