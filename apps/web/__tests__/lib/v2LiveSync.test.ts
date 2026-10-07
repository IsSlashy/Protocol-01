import { afterEach, describe, expect, it, vi } from 'vitest';
import { liveWallet, meteredMirror, timedFetch } from '@/lib/v2/live/adapter';
import { backupFileName, chosenMedium, type ChosenMedium, type MediumTarget } from '@/lib/v2/live/backupMedia';
import type { RawStore } from '@/lib/v2/live/idbStore';

/**
 * Hotfix 2026-10-07 (founder, live): after "Save the backup and continue" the setup dialog spun for minutes, because
 * the adapter's writeBackup (and unlock) awaited the whole first sync of the pool before the dialog could close. The
 * dialog now closes once the backup is written and read back; the sync runs in the background with a state the
 * balance card shows (progress, a plain failure with a retry, and a stall that ends instead of spinning forever).
 */

function rawStore(init: Record<string, unknown> = {}): RawStore {
  const m = new Map<string, unknown>(Object.entries(init));
  return {
    getAny: async (k) => m.get(k),
    putAny: async (k, v) => void m.set(k, v),
    get: async (k) => (m.get(k) instanceof Uint8Array ? (m.get(k) as Uint8Array) : undefined),
    put: async (k, v) => void m.set(k, v.slice()),
    delete: async (k) => void m.delete(k),
    keys: async () => [...m.keys()],
  };
}

function fakeMedium(): ChosenMedium {
  let t: MediumTarget | null = null;
  return {
    id: 'local', kind: 'local',
    target: () => t,
    offers: () => [{ id: 'download', label: 'v2.setup.mediumDownload' }],
    choose: async (x) => void (t = x),
    resume: async () => ((t = 'download'), true),
    write: async () => {},
    read: async () => null,
    readBack: () => {},
  } as ChosenMedium;
}

/** A core whose sync runs until the test settles it (the first sync of about 1,200 windows on devnet today). */
function fakeCore() {
  const runs: { ok: () => void; fail: (e: unknown) => void }[] = [];
  const core = {
    on: () => () => {},
    create: vi.fn(async () => ({ words: Array.from({ length: 24 }, (_, i) => `w${i}`), mode: 'everlasting' })),
    unlock: vi.fn(async () => {}),
    vault: () => ({ writePending: async () => {}, restoreTest: async () => [] }),
    staticAddress: vi.fn(async () => ({ d: 1, text: 'styx-static-address' })),
    sync: vi.fn(() => new Promise<void>((ok, fail) => runs.push({ ok, fail }))),
    replica: { nextEpoch: 0n },
    poolParams: () => { throw new Error('locked'); },
  };
  return { core, runs };
}

async function openWith(o: { state?: 'none' | 'locked'; stallMs?: number; retryMs?: readonly number[]; meter?: ReturnType<typeof meteredMirror>['meter'] } = {}) {
  const f = fakeCore();
  const store = rawStore(o.state === 'locked' ? { 'wallet:ms': new Uint8Array(32).fill(7), 'v2:backup-target': 'download' } : {});
  const live = await liveWallet({ core: f.core as never, chainParams: null, medium: fakeMedium(), store, meter: o.meter, stallMs: o.stallMs, retryMs: o.retryMs });
  const events: string[] = [];
  live.view().on((e) => events.push(e.kind));
  return { ...f, live, events };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.useRealTimers());

describe('the setup dialog closes before the first sync (hotfix 2026-10-07)', () => {
  it('create then writeBackup resolves while the first sync still runs: ready, the static address made, the sync in the background', async () => {
    const A = await openWith();
    await A.live.setup.create({ mode: 'everlasting' });
    let resolved = false;
    const done = A.live.setup.writeBackup('download').then(() => (resolved = true));
    await flush();
    await flush();
    await done;
    expect(resolved).toBe(true);
    expect(A.live.setup.state()).toBe('ready');
    expect(A.core.staticAddress).toHaveBeenCalledTimes(1);
    expect(A.core.sync).toHaveBeenCalledTimes(1);
    expect(A.live.view().syncState!()).toMatchObject({ phase: 'syncing', everSynced: false, error: null });
    A.runs[0].ok();
    await flush();
    expect(A.live.view().syncState!()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    expect(A.events).toContain('syncState');
  });

  it('unlock resolves while the first sync still runs', async () => {
    const A = await openWith({ state: 'locked' });
    expect(A.live.setup.state()).toBe('locked');
    await A.live.setup.unlock();
    expect(A.live.setup.state()).toBe('ready');
    expect(A.live.view().syncState!().phase).toBe('syncing');
    A.runs[0].ok();
    await flush();
    expect(A.live.view().syncState!().phase).toBe('synced');
  });

  it('the periodic sync joins the running one instead of starting a second', async () => {
    const A = await openWith({ state: 'locked' });
    await A.live.setup.unlock();
    const again = A.live.sync();
    expect(A.core.sync).toHaveBeenCalledTimes(1);
    A.runs[0].ok();
    await again;
    expect(A.live.view().syncState!().phase).toBe('synced');
  });

  it('production 2026-10-07: a network failure runs the sync again by itself, and the card keeps saying syncing', async () => {
    const A = await openWith({ state: 'locked', retryMs: [10] });
    await A.live.setup.unlock();
    A.runs[0].fail(new Error('mirror: HTTP 500'));
    await flush();
    expect(A.live.view().syncState!().phase).toBe('syncing');
    await new Promise((ok) => setTimeout(ok, 30));
    expect(A.core.sync).toHaveBeenCalledTimes(2);
    A.runs[1].ok();
    await flush();
    expect(A.live.view().syncState!()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
  });

  // retryMs [] = what the card shows once the runner's own retries are spent (pool-core test/syncRetry.test.ts covers them)
  it('a failed sync says whether the network or the check failed, and resync runs it again', async () => {
    const A = await openWith({ state: 'locked', retryMs: [] });
    await A.live.setup.unlock();
    A.runs[0].fail(new Error('mirror: HTTP 502'));
    await flush();
    expect(A.live.view().syncState!()).toMatchObject({ phase: 'failed', error: 'network', everSynced: false });
    A.live.view().resync!();
    expect(A.live.view().syncState!().phase).toBe('syncing');
    A.runs[1].fail(Object.assign(new Error('checkpoint does not match the chain'), { name: 'SyncError' }));
    await flush();
    expect(A.live.view().syncState!()).toMatchObject({ phase: 'failed', error: 'check' });
  });

  it('a sync with no progress for the stall time ends as failed instead of spinning, and still lands if it finishes later', async () => {
    vi.useFakeTimers();
    const A = await openWith({ state: 'locked', stallMs: 5_000, retryMs: [] });
    await A.live.setup.unlock();
    expect(A.live.view().syncState!().phase).toBe('syncing');
    await vi.advanceTimersByTimeAsync(7_000);
    expect(A.live.view().syncState!()).toMatchObject({ phase: 'failed', error: 'network' });
    A.runs[0].ok();
    await vi.advanceTimersByTimeAsync(10);
    expect(A.live.view().syncState!()).toMatchObject({ phase: 'synced', everSynced: true });
  });

  it('progress: the windows the mirror has completed and the ones this device holds', async () => {
    const m = meteredMirror({ lastCompletedEpoch: async () => 9n, window: async () => new Uint8Array(1) });
    const A = await openWith({ state: 'locked', meter: m.meter });
    await A.live.setup.unlock();
    await m.mirror.lastCompletedEpoch();
    await m.mirror.window(0n);
    await m.mirror.window(1n);
    await m.mirror.window(2n);
    expect(A.live.view().syncState!()).toMatchObject({ phase: 'syncing', done: 3, total: 10 });
  });
});

describe('a mirror read that hangs fails in time (hotfix 2026-10-07)', () => {
  it('no answer within the limit: rejects, so the mirror client retries it', async () => {
    vi.useFakeTimers();
    const hung = timedFetch(() => new Promise(() => {}), 1_000);
    const p = hung('https://styx.test/api/v2/mirror?epoch=1');
    const seen = p.then(() => 'ok', () => 'failed');
    await vi.advanceTimersByTimeAsync(1_100);
    expect(await seen).toBe('failed');
  });

  it('a body that never arrives also fails in time; a quick answer passes through', async () => {
    vi.useFakeTimers();
    const slowBody = timedFetch(async () => ({ ok: true, status: 200, arrayBuffer: () => new Promise<ArrayBuffer>(() => {}), json: async () => ({}) }), 1_000);
    const r = await slowBody('https://styx.test/x');
    const seen = r.arrayBuffer().then(() => 'ok', () => 'failed');
    await vi.advanceTimersByTimeAsync(1_100);
    expect(await seen).toBe('failed');
    const quick = timedFetch(async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2]).buffer, json: async () => ({ epoch: '4' }) }), 1_000);
    expect(await (await quick('https://styx.test/y')).json()).toEqual({ epoch: '4' });
  });
});

describe('the backup file says what it is (founder 2026-10-07)', () => {
  it('is named styx-private-backup-YYYY-MM-DD.styx, in the download and the file picker', async () => {
    expect(backupFileName(new Date(2026, 9, 7, 11, 15))).toBe('styx-private-backup-2026-10-07.styx');
    let suggested = '';
    const names: string[] = [];
    const doc = {
      createElement: () => { const a = { href: '', download: '', click: () => names.push(a.download), remove: () => {} }; return a; },
      body: { appendChild: () => {} },
    };
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
    const win = { document: doc, showSaveFilePicker: async (o: { suggestedName: string }) => ((suggested = o.suggestedName), { createWritable: async () => ({ write: async () => {}, close: async () => {} }), getFile: async () => new Blob([]) }) };
    const m = chosenMedium(rawStore(), win as never);
    await m.choose('file');
    expect(suggested).toMatch(/^styx-private-backup-\d{4}-\d{2}-\d{2}\.styx$/);
    await m.choose('download');
    await m.write(new Uint8Array([1]));
    expect(names[0]).toMatch(/^styx-private-backup-\d{4}-\d{2}-\d{2}\.styx$/);
    vi.unstubAllGlobals();
  });
});

describe('plug and play in the adapter (founder 2026-10-07 point 78)', () => {
  it('ready from the start with no setup step; sync, progress and events are those of the private balance', async () => {
    const f = fakeCore();
    const listeners = new Set<(e: { kind: string }) => void>();
    const pb = {
      wallet: f.core,
      created: true,
      sync: vi.fn(async () => {}),
      syncState: () => ({ phase: 'syncing', done: 3, total: 10, startedAt: 1, everSynced: false, error: null }),
      on: (l: (e: { kind: string }) => void) => (listeners.add(l), () => listeners.delete(l)),
    };
    const live = await liveWallet({ core: f.core as never, chainParams: null, medium: fakeMedium(), store: rawStore(), plug: pb as never });
    expect(live.setup.state()).toBe('ready');
    expect(live.ready()).toBe(true);
    expect(live.view().syncState!()).toMatchObject({ phase: 'syncing', done: 3, total: 10 });
    const seen: string[] = [];
    live.view().on((e) => seen.push(e.kind));
    listeners.forEach((l) => l({ kind: 'syncProgress' }));
    expect(seen).toContain('syncProgress');
    await live.sync();
    live.view().resync!();
    expect(pb.sync).toHaveBeenCalledTimes(2);
    expect(f.core.sync).not.toHaveBeenCalled();
    await flush();
    await flush();
    expect(f.core.staticAddress).toHaveBeenCalledTimes(1);
    expect(live.view().address!()).toBe('styx-static-address');
  });
});
