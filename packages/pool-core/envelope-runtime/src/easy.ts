/**
 * The private balance in one or two calls (founder 2026-10-07 point 78, "plug and play"; a partner app such as Loofta
 * should not feel it). Framework-free: no React, DOM or Next; the caller injects a key-value storage, the wallet
 * deps of createStyxWallet and a local key.
 *
 *   const localKey = localKeyFromSignature(await signer.signMessage(utf8(unlockMessage({ domain, address }))), address);
 *   const pb = await openPrivateBalance({ deps, storage, windows, localKey });
 *
 * What it does, and nothing else:
 * - creates the private balance silently on the first open, in RECOVERABLE mode, from a master secret drawn from the
 *   CSPRNG (never from a wallet signature; SPEC-DELTA 4.1), and opens it by itself on the next ones;
 * - keeps that master secret on the device sealed under the local key (XChaCha20-Poly1305), a key derived from the
 *   wallet's signature of a fixed message: it only seals the local copy, it is never a protocol secret, and the 24
 *   words do not depend on it;
 * - syncs in the background (never awaited by an open), with its progress, a plain failure kind and a stall limit;
 * - keeps the completed mirror windows (public, the same for every wallet) so a reopen fetches only the new epochs;
 *   every window, kept or fetched, goes through the core's sync and its check against the chain exactly as before,
 *   and a failed check drops the kept windows and starts again from the network;
 * - says whether the 24 words were noted (the backup reminder), and restores from the 24 words.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { concat, u32le, utf8 } from '../../src/felt';
import { compactWindow, expandWindow } from '../../src/mirror/index';
import { platformCsprng, randomBytes, type Csprng } from '../../src/rng';
import { deriveKeys, msFromWords, newMasterSecret, wordsLocalKey, wordsOf, wordsStoreTag } from './keys';
import { isVaultRow, Vault, type KeyValueStore } from './vault';
import { refusedWindow, type MirrorClient } from './sync';
import type { FetchLike } from './transport/http';
import { createStyxWallet, type StyxWallet } from './wallet/core';
import type { StyxEvent, StyxWalletDeps } from './wallet/types';

/** The core's storage keys this module seals (the master secret, the mode and the counters), and its own. */
const SEALED_PREFIXES = ['wallet:', 'easy:'];
const MS_KEY = 'wallet:ms';
const NOTED_KEY = 'easy:words-noted';
/** PrivateBalance.records: the app's own records of this balance (hardening 2026-10-19, vaultids) */
const RECORDS_PREFIX = 'easy:app:';

export { localKeyFromSignature, unlockMessage } from '../../src/localKey';
/** moved to mirror/index.ts (rangeblocks-2026-10-17: a mirror range carries its windows in this form) */
export { compactWindow, expandWindow } from '../../src/mirror/index';

/** The 24 words given do not open the private balance this device keeps: nothing was changed. */
export class RestoreMismatchError extends Error {
  readonly code = 'mismatch';
  constructor() {
    super('these 24 words do not open the private balance kept on this device');
    this.name = 'RestoreMismatchError';
  }
}

/** A restore refused before anything changed: `invalid-words` (not 24 valid BIP-39 words) or `not-empty`. */
export class RestoreRefusedError extends Error {
  constructor(readonly code: 'invalid-words' | 'not-empty', msg: string) {
    super(msg);
    this.name = 'RestoreRefusedError';
  }
}

function wordsChecked(words: string[]): Uint8Array {
  try {
    return msFromWords(words);
  } catch {
    throw new RestoreRefusedError('invalid-words', 'the 24 words are not valid');
  }
}

export class WrongLocalKeyError extends Error {
  constructor() {
    super('the private balance on this device was sealed by another wallet signature');
    this.name = 'WrongLocalKeyError';
  }
}

/** The storage the core reads, with the master secret and this module's keys sealed under the local key. */
export function sealedStorage(inner: KeyValueStore, localKey: Uint8Array, rng: Csprng = platformCsprng): KeyValueStore {
  if (localKey.length !== 32) throw new Error('local key: 32 bytes');
  const sealed = (k: string) => SEALED_PREFIXES.some((p) => k.startsWith(p));
  const aead = (k: string, nonce: Uint8Array) => xchacha20poly1305(localKey, nonce, utf8(`P01/v2/local:${k}`));
  return {
    async get(k) {
      const b = await inner.get(k);
      if (!b || !sealed(k)) return b;
      try {
        return aead(k, b.subarray(0, 24)).decrypt(b.subarray(24));
      } catch {
        throw new WrongLocalKeyError();
      }
    },
    async put(k, v) {
      if (!sealed(k)) return inner.put(k, v);
      const nonce = randomBytes(rng, 24);
      return inner.put(k, concat(nonce, aead(k, nonce).encrypt(v)));
    },
    delete: (k) => inner.delete(k),
    keys: () => inner.keys(),
  };
}

/** privacy-2026-11 fix 4: the sealed copy of a clear master secret, written and read back before the clear row goes */
const SEAL_STAGE_KEY = 'easy:seal-stage';

/**
 * privacy-2026-11 fix 4 (plan review W5): a private balance made the earlier way (the web app's store "styx-v2-wallet",
 * made on 2026-10-07 between 10:11 and 15:27 UTC) keeps its master secret and its other `wallet:` rows in clear, so a
 * dump of the browser's storage holds its 24 words and any wallet connected on the device opens it. At open, under the
 * local key of the wallet that opens it, they are sealed the way a plug-and-play balance's rows are (sealedStorage):
 *
 * - the master secret first, crash-safe: its sealed copy is written to a staging row and read back; only then is the
 *   clear row overwritten by a sealed one, which is read back; the staging row goes last, once every row is sealed;
 * - then every other clear row under the sealed prefixes, each written sealed and read back;
 * - run again (a crash, a tab closed), it finishes what is left; a staging row or a master secret sealed under another
 *   wallet's key means that wallet opened it first: nothing is changed ('other').
 *
 * 'none': no balance in this store; 'sealed': rows were sealed now; 'already': all were sealed under this key.
 * A read back that differs throws before the clear row it copies is touched. The vault rows are sealed under the
 * vault's own key already and are not changed.
 */
export async function sealClearBalance(raw: KeyValueStore, localKey: Uint8Array, rng: Csprng = platformCsprng): Promise<'none' | 'sealed' | 'already' | 'other'> {
  const sealed = sealedStorage(raw, localKey, rng);
  const opened = async (k: string): Promise<Uint8Array | null> => {
    try {
      return (await sealed.get(k)) ?? null;
    } catch {
      return null;
    }
  };
  const same = (a: Uint8Array | null, b: Uint8Array) => !!a && a.length === b.length && a.every((x, i) => x === b[i]);
  const ms = await raw.get(MS_KEY);
  if (!ms) return 'none';
  let changed = false;
  if (ms.length === 32) {
    const staged = await raw.get(SEAL_STAGE_KEY);
    if (staged) {
      // a crash left the staged copy: under this key it holds this secret; under another, that wallet came first
      const copy = await opened(SEAL_STAGE_KEY);
      if (!copy) return 'other';
      if (!same(copy, ms)) throw new Error('seal: the staged copy is not the master secret of this store');
    } else {
      await sealed.put(SEAL_STAGE_KEY, ms);
      if (!same(await opened(SEAL_STAGE_KEY), ms)) throw new Error('seal: the staged copy did not read back');
    }
    await sealed.put(MS_KEY, ms);
    if (!same(await opened(MS_KEY), ms)) throw new Error('seal: the sealed master secret did not read back');
    changed = true;
  } else if (!(await opened(MS_KEY))) {
    return 'other';
  }
  for (const k of await raw.keys()) {
    if (k === MS_KEY || k === SEAL_STAGE_KEY || !SEALED_PREFIXES.some((p) => k.startsWith(p))) continue;
    if (await opened(k)) continue; // sealed under this key already
    const v = await raw.get(k);
    if (!v) continue;
    await sealed.put(k, v);
    if (!same(await opened(k), v)) throw new Error(`seal: the row ${k} did not read back`);
    changed = true;
  }
  if (await raw.get(SEAL_STAGE_KEY)) {
    await raw.delete(SEAL_STAGE_KEY);
    changed = true;
  }
  return changed ? 'sealed' : 'already';
}

/** The app's own records of a balance (PrivateBalance.records), sealed under the local key, over any raw store. */
export function sealedRecords(raw: KeyValueStore, localKey: Uint8Array, rng: Csprng = platformCsprng): KeyValueStore {
  return recordsOf(sealedStorage(raw, localKey, rng));
}

function recordsOf(storage: KeyValueStore): KeyValueStore {
  return {
    get: (k) => storage.get(RECORDS_PREFIX + k),
    put: (k, v) => storage.put(RECORDS_PREFIX + k, v),
    delete: (k) => storage.delete(RECORDS_PREFIX + k),
    keys: async () => (await storage.keys()).filter((k) => k.startsWith(RECORDS_PREFIX)).map((k) => k.slice(RECORDS_PREFIX.length)),
  };
}

/** What the mirror reported and what was fetched: the sync's progress, and the time of the last move. */
export interface SyncMeter {
  last: bigint | null;
  next: bigint;
  movedAt: number;
  onMove: (() => void) | null;
}

/** The mirror as the core reads it, counted. */
export function meteredMirror(m: MirrorClient): { mirror: MirrorClient; meter: SyncMeter } {
  const meter: SyncMeter = { last: null, next: 0n, movedAt: Date.now(), onMove: null };
  const moved = () => {
    meter.movedAt = Date.now();
    meter.onMove?.();
  };
  return {
    meter,
    mirror: {
      async lastCompletedEpoch() {
        const e = await m.lastCompletedEpoch();
        meter.last = e;
        moved();
        return e;
      },
      async window(e) {
        const b = await m.window(e);
        if (e + 1n > meter.next) meter.next = e + 1n;
        moved();
        return b;
      },
    },
  };
}

/** A fetch whose answer (headers, then body) must come within `ms`, else it fails like a dropped connection. */
export function timedFetch(f: FetchLike, ms: number): FetchLike {
  return async (url, init) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_ok, fail) => {
      timer = setTimeout(() => fail(new Error(`no answer within ${ms} ms`)), ms);
    });
    late.catch(() => {});
    const within = <T>(p: Promise<T>) => Promise.race([p, late]);
    const body = <T>(p: Promise<T>) => within(p).finally(() => clearTimeout(timer));
    const r = await within(f(url, init)).catch((e: unknown) => {
      clearTimeout(timer);
      throw e;
    });
    return { ok: r.ok, status: r.status, arrayBuffer: () => body(r.arrayBuffer()), json: () => body(r.json()) };
  };
}

const CHUNK = 64n;
/** the first u32 of a record of compact windows; a record of padded windows (fba48ac6 and before) starts with the
 * length + 1 of its first window, never this */
const COMPACT_RECORD = 0xffffffff;

/**
 * Completed mirror windows kept in `store`, 64 to a record, so a reopen reads them from the device; a window not
 * kept is fetched with up to `prefetch` of the next ones at once (the same windows every wallet fetches). Nothing is
 * trusted here: the core applies kept windows exactly like fetched ones and its sync checks them against the chain.
 * Kept compact (compactWindow): a cold sync held about 1.3 GB of padded windows (syncstudy 2026-10-14). A record of
 * padded windows from an earlier version is read the same and written again compact.
 */
export function cachedMirror(m: MirrorClient, store: KeyValueStore, o: { prefetch?: number } = {}): MirrorClient & { clear(): Promise<void>; dropFrom(e: bigint): Promise<void> } {
  const prefetch = BigInt(Math.max(1, o.prefetch ?? 8));
  const chunks = new Map<bigint, (Uint8Array | undefined)[]>();
  const inflight = new Map<bigint, Promise<Uint8Array>>();
  let last: bigint | null = null;
  const key = (c: bigint) => `mirror:win:${c.toString()}`;

  async function chunkOf(c: bigint) {
    let ws = chunks.get(c);
    if (ws) return ws;
    const read = decodeChunk((await store.get(key(c)).catch(() => undefined)) ?? null);
    ws = read.ws;
    chunks.set(c, ws);
    if (read.padded) await store.put(key(c), encodeChunk(ws)).catch(() => {});
    return ws;
  }
  async function keep(e: bigint, b: Uint8Array) {
    const c = e / CHUNK;
    const ws = await chunkOf(c);
    ws[Number(e % CHUNK)] = compactWindow(b);
    // a record is written when it is full, and the newest one at each window it gains (prefetched windows land out
    // of order); a crash only costs a refetch
    const full = ws.filter(Boolean).length === Number(CHUNK);
    if (full || (last !== null && c === last / CHUNK)) await store.put(key(c), encodeChunk(ws)).catch(() => {});
  }
  function fetchOne(e: bigint): Promise<Uint8Array> {
    let p = inflight.get(e);
    if (!p) {
      p = m.window(e).then(async (b) => {
        await keep(e, b);
        return b;
      });
      p.finally(() => inflight.delete(e)).catch(() => {});
      inflight.set(e, p);
    }
    return p;
  }
  return {
    async lastCompletedEpoch() {
      last = await m.lastCompletedEpoch();
      return last;
    },
    async window(e) {
      const ws = await chunkOf(e / CHUNK);
      const kept = ws[Number(e % CHUNK)];
      if (kept) {
        try {
          return expandWindow(kept);
        } catch {
          ws[Number(e % CHUNK)] = undefined; // an unreadable kept window is fetched again
        }
      }
      const end = last !== null && last < e + prefetch - 1n ? last : e + prefetch - 1n;
      for (let k = e + 1n; k <= end; k++) {
        const cs = await chunkOf(k / CHUNK);
        if (!cs[Number(k % CHUNK)]) fetchOne(k).catch(() => {});
      }
      return fetchOne(e);
    },
    async clear() {
      chunks.clear();
      for (const k of await store.keys()) if (k.startsWith('mirror:win:')) await store.delete(k);
    },
    /** the kept windows of epoch e and after go (the device and this cache); the ones before stay */
    async dropFrom(e) {
      const c0 = e / CHUNK;
      for (const c of [...chunks.keys()]) if (c > c0) chunks.delete(c);
      for (const k of await store.keys()) if (k.startsWith('mirror:win:') && BigInt(k.slice('mirror:win:'.length)) > c0) await store.delete(k);
      const ws = await chunkOf(c0);
      for (let i = Number(e % CHUNK); i < Number(CHUNK); i++) ws[i] = undefined;
      await (ws.some(Boolean) ? store.put(key(c0), encodeChunk(ws)) : store.delete(key(c0))).catch(() => {});
    },
  };
}

function encodeChunk(ws: (Uint8Array | undefined)[]): Uint8Array {
  const parts: Uint8Array[] = [u32le(COMPACT_RECORD)];
  for (let i = 0; i < Number(CHUNK); i++) {
    const w = ws[i];
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, w ? w.length + 1 : 0, true);
    parts.push(len);
    if (w) parts.push(w);
  }
  return concat(...parts);
}

/** a record's windows, compact; `padded`: an earlier version's record, to be written again compact */
function decodeChunk(b: Uint8Array | null): { ws: (Uint8Array | undefined)[]; padded: boolean } {
  const ws: (Uint8Array | undefined)[] = new Array(Number(CHUNK)).fill(undefined);
  if (!b) return { ws, padded: false };
  try {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const compact = dv.getUint32(0, true) === COMPACT_RECORD;
    let at = compact ? 4 : 0;
    for (let i = 0; i < Number(CHUNK); i++) {
      const n = dv.getUint32(at, true);
      at += 4;
      if (n > 0) {
        if (at + n - 1 > b.length) throw new Error('kept record truncated');
        ws[i] = compact ? b.slice(at, at + n - 1) : compactWindow(b.subarray(at, at + n - 1));
        at += n - 1;
      }
    }
    return { ws, padded: !compact && ws.some(Boolean) };
  } catch {
    return { ws: new Array(Number(CHUNK)).fill(undefined), padded: false }; // an unreadable record is fetched again
  }
}

/** The sync with the pool, as the screens show it. */
export interface SyncState {
  /** idle before the first run, syncing while one runs, synced once one completed, failed when the last one stopped */
  phase: 'idle' | 'syncing' | 'synced' | 'failed';
  /** completed windows this device holds, and how many the mirror has (null until it said) */
  done: number;
  total: number | null;
  startedAt: number | null;
  /** at least one run completed: until then the balance is not known */
  everSynced: boolean;
  /** why the last run stopped: the network (no answer in time, an HTTP error) or the check against the chain */
  error: 'network' | 'check' | null;
}

/** a run with no new window and no answer for this long ends as failed (it may still land later) */
export const STALL_MS = 90_000;
/** one mirror read (headers and body) that does not answer in this long fails; the mirror client tries it again */
export const MIRROR_TIMEOUT_MS = 30_000;
const PROGRESS_MS = 500;
/** a run that fails on the network is run again by itself after these waits before it reports the failure */
export const SYNC_RETRY_MS: readonly number[] = [5_000, 15_000, 45_000];

/**
 * One sync at a time in the background (a second caller joins the running one), its state, and progress events at
 * most every 500 ms. `sync` is the core's sync; `held` the windows the core holds (replica.nextEpoch).
 */
export function syncRunner(o: { sync: () => Promise<unknown>; held: () => bigint; meter?: SyncMeter; stallMs?: number; retryMs?: readonly number[]; onChange: (kind: 'syncState' | 'syncProgress') => void }) {
  const stallMs = o.stallMs ?? STALL_MS;
  const retryMs = o.retryMs ?? SYNC_RETRY_MS;
  const st: Omit<SyncState, 'done' | 'total'> = { phase: 'idle', startedAt: null, everSynced: false, error: null };
  let running: Promise<void> | null = null;
  let lastPing = 0;
  if (o.meter) {
    o.meter.onMove = () => {
      if (Date.now() - lastPing < PROGRESS_MS) return;
      lastPing = Date.now();
      o.onChange('syncProgress');
    };
  }
  function state(): SyncState {
    const held = o.held();
    const next = o.meter && o.meter.next > held ? o.meter.next : held;
    const total = o.meter?.last != null ? Number(o.meter.last) + 1 : null;
    return { ...st, done: total !== null ? Math.min(Number(next), total) : Number(next), total };
  }
  function run(): Promise<void> {
    if (running) return running;
    Object.assign(st, { phase: 'syncing', startedAt: Date.now(), error: null });
    o.onChange('syncState');
    // one attempt: the core's sync against the stall limit
    const once = (): Promise<void> => {
      const startedAt = Date.now();
      const work = o.sync().then(() => void Object.assign(st, { phase: 'synced', everSynced: true, error: null }));
      // an attempt that ends after its stall still counts, and wakes the screens
      work.then(() => o.onChange('syncState'), () => {});
      const stalled = new Promise<never>((_ok, fail) => {
        const timer = setInterval(() => {
          if (Date.now() - Math.max(startedAt, o.meter?.movedAt ?? 0) > stallMs) {
            clearInterval(timer);
            fail(new Error('the sync made no progress'));
          }
        }, Math.min(1_000, stallMs));
        work.then(() => clearInterval(timer), () => clearInterval(timer));
      });
      return Promise.race([work, stalled]);
    };
    // a network failure or a stall is run again by itself, after retryMs[k], before it is reported (production
    // 2026-10-07: one 500 of the worker's ?last=1 showed "Syncing stopped" right after a landed send); a failed check
    // against the chain is reported at once
    // read through a call: an attempt that stalled may still land while the next one waits
    const synced = () => st.phase === 'synced';
    const attempt = (k: number): Promise<void> =>
      once().catch(async (e: unknown) => {
        if (synced()) return;
        const check = (e as { name?: string } | null)?.name === 'SyncError';
        if (check || k >= retryMs.length) {
          Object.assign(st, { phase: 'failed', error: check ? 'check' : 'network' });
          throw e;
        }
        await new Promise((ok) => setTimeout(ok, retryMs[k]));
        if (synced()) return;
        return attempt(k + 1);
      });
    const r: Promise<void> = attempt(0).finally(() => {
      if (running === r) running = null;
      o.onChange('syncState');
    });
    running = r;
    return r;
  }
  return { run, state };
}

export interface BackupReminder {
  /** the user said the 24 words are written down */
  wordsNoted: boolean;
  /** the private balance holds funds while the words are not noted: say it louder */
  urgent: boolean;
}

export interface PrivateBalance {
  /** the open core: requests, payments, claims, deposits */
  readonly wallet: StyxWallet;
  /**
   * The app's own records of this balance (the screens' Styx address, a scheduled send, the guard decisions, the short
   * links' ids and times), sealed under the local key like the master secret (hardening 2026-10-19, vaultids: a dump of
   * the browser's storage without the wallet names nothing). They go with the balance at a restore.
   */
  readonly records: KeyValueStore;
  /** this open made a new private balance */
  readonly created: boolean;
  sync(): Promise<void>;
  syncState(): SyncState;
  backup(): BackupReminder;
  /** the 24 words of this private balance (show them only on the user's request) */
  words(): Promise<string[]>;
  markWordsNoted(): Promise<void>;
  /** a restore here replaces nothing of value: no note, request or deposit in this private balance yet */
  canRestore(): boolean;
  /** rebuild from the 24 words: everything is found again by scanning the pool */
  restore(words: string[]): Promise<void>;
  on(listener: (e: { kind: string }) => void): () => void;
  close(): void;
}

export interface OpenOptions {
  /** createStyxWallet's deps; storage, media and mirror are this module's */
  deps: Omit<StyxWalletDeps, 'storage' | 'media'>;
  /** the private balance's own storage (one per wallet address) */
  storage: KeyValueStore;
  /** the completed mirror windows (public, may be shared by every private balance of the device) */
  windows?: KeyValueStore;
  localKey: Uint8Array;
  /** words mode: a storage with no balance gets one made from these 32 bytes (wordsSession), not from new ones */
  createMs?: Uint8Array;
  stallMs?: number;
  /** the waits before a failed sync runs again by itself (SYNC_RETRY_MS by default) */
  retryMs?: readonly number[];
}

/**
 * Restore from the 24 words where the device keeps a balance it cannot open (WrongLocalKeyError) or keeps none: the
 * entries kept must open under these words, else RestoreMismatchError and nothing is changed.
 */
export async function restorePrivateBalance(o: OpenOptions & { words: string[] }): Promise<PrivateBalance> {
  return openPrivateBalance({ ...o, restoreWords: o.words });
}

/**
 * Open the private balance of this device under `localKey`: create it (recoverable mode) when the storage holds
 * none, else open it. Never waits for the sync. Throws WrongLocalKeyError when the storage was sealed under another
 * key (another wallet, or a wallet whose signature changed): the caller offers a restore from the 24 words.
 */
export async function openPrivateBalance(o: OpenOptions & { restoreWords?: string[] }): Promise<PrivateBalance> {
  const storage = sealedStorage(o.storage, o.localKey, o.deps.rng);
  const listeners = new Set<(e: { kind: string }) => void>();
  const ping = (kind: string) => {
    for (const l of [...listeners]) l({ kind });
  };
  const cached = o.windows ? cachedMirror(o.deps.mirror, o.windows) : null;
  const metered = meteredMirror(cached ?? o.deps.mirror);
  // tor-2026-10-14: a closed balance pulls nothing more. Its running sync stops at the next window, before its check
  // reads the chain (a page that replaced its Connection kept a second sync going to its end on the old one)
  let closed = false;
  const shut = () => Promise.reject(new Error('the private balance is closed'));
  const mirror: MirrorClient = {
    lastCompletedEpoch: () => (closed ? shut() : metered.mirror.lastCompletedEpoch()),
    window: (e) => (closed ? shut() : metered.mirror.window(e)),
  };
  let core = build();
  let created = false;
  let noted = false;

  function build() {
    const c = createStyxWallet({ ...o.deps, storage, media: [], mirror });
    c.on((e: StyxEvent) => ping(e.kind));
    return c;
  }

  /** the words, checked; the entries kept here must open under them (`wipe`: the caller knows they hold nothing) */
  async function restoreInto(words: string[], wipe: boolean) {
    const ms = wordsChecked(words);
    if (wipe) {
      for (const k of await o.storage.keys()) if (isVaultRow(k)) await o.storage.delete(k);
    } else {
      try {
        await new Vault(o.storage, [], deriveKeys(ms).bk, o.deps.rng ?? platformCsprng, 'recoverable').load();
      } catch {
        throw new RestoreMismatchError();
      }
    }
    core.lock();
    for (const k of await o.storage.keys()) if (SEALED_PREFIXES.some((p) => k.startsWith(p))) await o.storage.delete(k);
    metered.meter.next = 0n;
    core = build();
    await core.restore({ words: wordsOf(ms), mode: 'recoverable' });
    await storage.put(NOTED_KEY, utf8('1'));
    noted = true;
    created = false;
  }

  if (o.restoreWords) {
    await restoreInto(o.restoreWords, false);
  } else if (await o.storage.get(MS_KEY)) {
    await storage.get(MS_KEY); // throws WrongLocalKeyError under another key
    await core.unlock();
    noted = !!(await storage.get(NOTED_KEY));
  } else {
    await core.create({ mode: 'recoverable', ...(o.createMs ? { ms: o.createMs } : {}) });
    created = true;
  }

  let retried = false;
  async function syncOnce() {
    if (closed) return;
    const c = core;
    try {
      await c.sync();
    } catch (e) {
      // a core a restore replaced meanwhile failed because it was closed, or the balance was: nothing to report or
      // recover
      if (c !== core || closed) return;
      // keep-windows 2026-10-15: only windows that fail their own check are dropped and read again from the network,
      // once, into the same core. A window the replica refused (it does not decode, is out of order or breaks a rule
      // of the pool): the kept windows from it on. The synced windows against the chain (the check covers every leaf
      // and every VJS at once, so no single window is to blame): every kept window. Anything else (a read that failed
      // or answered an error, the storage) keeps the windows and goes to the runner's retries; it once cleared them all
      // and read the pool again from epoch 0 (torctl 4b, speedstudy).
      const at = refusedWindow(e);
      const mismatch = at === null && (e as { name?: string } | null)?.name === 'SyncError';
      // rangeblocks-2026-10-17: the refused windows may have come in a range; from now on they come one by one
      if (at !== null || mismatch) o.deps.mirror.dropRanges?.();
      if (!cached || retried || (at === null && !mismatch)) throw e;
      retried = true;
      await (at === null ? cached.clear() : cached.dropFrom(at));
      c.replica.reset();
      metered.meter.next = 0n;
      await c.sync();
    }
  }
  // one runner per core: a restore starts a fresh one rather than joining a run of the core it replaced
  const newRunner = () => syncRunner({ sync: syncOnce, held: () => core.replica.nextEpoch, meter: metered.meter, stallMs: o.stallMs, retryMs: o.retryMs, onChange: ping });
  let runner = newRunner();
  runner.run().catch(() => {});

  const holdsValue = () => core.vault().all().some((e) => e.type !== 'static');
  return {
    get wallet() {
      return core;
    },
    get created() {
      return created;
    },
    records: recordsOf(storage),
    sync: () => runner.run(),
    syncState: () => runner.state(),
    backup() {
      let funds = false;
      try {
        funds = core.balance().totalLamports > 0n;
      } catch {
        funds = false;
      }
      return { wordsNoted: noted, urgent: !noted && funds };
    },
    async words() {
      const ms = await storage.get(MS_KEY);
      if (!ms) throw new Error('no private balance on this device');
      return wordsOf(ms);
    },
    async markWordsNoted() {
      await storage.put(NOTED_KEY, utf8('1'));
      noted = true;
      ping('backupState');
    },
    canRestore: () => !holdsValue(),
    async restore(words) {
      wordsChecked(words);
      if (holdsValue()) throw new RestoreRefusedError('not-empty', 'this private balance already holds notes or requests: a restore here would replace them');
      // the balance made on this device holds nothing yet (its static address only): it goes
      await restoreInto(words, true);
      ping('walletReady');
      runner = newRunner();
      runner.run().catch(() => {});
    },
    on(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    close() {
      closed = true;
      core.lock();
      listeners.clear();
    },
  };
}

/** Words mode: the stores of balances opened with the 24 words alone, one per set of words. */
export const WORDS_STORE_PREFIX = 'styx-v2-wb-';

/**
 * Words mode (founder picks 2026-10-15: "use without a wallet" everywhere, silent creation; wallet-2026-11-04): a private
 * balance with no browser wallet. Its local key and the name of its store come from the 24 words themselves
 * (keys.ts wordsLocalKey, wordsStoreTag), so nothing on the device opens it without them, and typing them again
 * reopens the same store. Hold it in memory only.
 */
export interface WordsSession {
  readonly words: string[];
  readonly storeName: string;
  readonly localKey: Uint8Array;
  /** the master secret, for a silent creation (openWordsBalance) */
  readonly ms: Uint8Array;
  /** the user typed these words (a restore when the device keeps no store of them), rather than a new balance */
  readonly typed: boolean;
}

/** A new words-mode balance (from the CSPRNG), or the session of 24 typed words (RestoreRefusedError when not valid). */
export function wordsSession(o: { words: string[] } | { rng?: Csprng } = {}): WordsSession {
  const typed = 'words' in o;
  const ms = typed ? wordsChecked(o.words) : newMasterSecret(o.rng ?? platformCsprng);
  const tag = wordsStoreTag(ms);
  return { words: wordsOf(ms), storeName: WORDS_STORE_PREFIX + Array.from(tag, (b) => b.toString(16).padStart(2, '0')).join(''), localKey: wordsLocalKey(ms), ms, typed };
}

/**
 * Open the words-mode balance of `session` in `storage` (the store named session.storeName): the store this device
 * keeps for these words, else a silent creation for new words, else a restore from the pool for typed ones. The balance
 * opened is checked to be the session's (RestoreMismatchError otherwise, nothing kept open).
 */
export async function openWordsBalance(o: Omit<OpenOptions, 'localKey' | 'createMs'> & { session: WordsSession }): Promise<PrivateBalance> {
  const s = o.session;
  const base = { ...o, localKey: s.localKey };
  const kept = !!(await o.storage.get(MS_KEY));
  const pb = kept
    ? await openPrivateBalance(base)
    : s.typed
      ? await restorePrivateBalance({ ...base, words: s.words })
      : await openPrivateBalance({ ...base, createMs: s.ms });
  if ((await pb.words()).join(' ') !== s.words.join(' ')) {
    pb.close();
    throw new RestoreMismatchError();
  }
  // whoever typed the words has them
  if (s.typed && !pb.backup().wordsNoted) await pb.markWordsNoted();
  return pb;
}
