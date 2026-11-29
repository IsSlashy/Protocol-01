/**
 * The authenticated local vault and the backups (SPEC-DELTA 9, backups items
 * 1 to 7; M19). New secrets are written, marked pending, to the vault AND to
 * at least one local backup medium BEFORE the irreversible step; the step is
 * refused when that write fails. Local media are the only places written per
 * event; the optional online copy is padded to one size and written only by
 * the fixed schedule (onlineTick), never by an event.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, toHex, utf8 } from '../../src/felt';
import { randomBytes, type Csprng } from '../../src/rng';
import {
  BACKUP_BLOCK_LAMPORTS, BACKUP_WARN_LAMPORTS, BACKUP_WARN_SECONDS,
} from './constants';

export interface KeyValueStore {
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, value: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export class MemoryStore implements KeyValueStore {
  readonly m = new Map<string, Uint8Array>();
  async get(k: string) { return this.m.get(k); }
  async put(k: string, v: Uint8Array) { this.m.set(k, v); }
  async delete(k: string) { this.m.delete(k); }
  async keys() { return [...this.m.keys()]; }
}

export interface BackupMedium {
  id: string;
  /** 'local': a drive, disk or a device of the user reached directly; 'online': optional padded copy */
  kind: 'local' | 'online';
  write(blob: Uint8Array): Promise<void>;
  read(): Promise<Uint8Array | null>;
}

export class MemoryMedium implements BackupMedium {
  blob: Uint8Array | null = null;
  writes: { at: number; bytes: number }[] = [];
  fail = false;
  constructor(readonly id: string, readonly kind: 'local' | 'online' = 'local', private clock: () => number = () => Date.now()) {}
  async write(b: Uint8Array) {
    if (this.fail) throw new Error(`medium ${this.id} unavailable`);
    this.blob = b.slice();
    this.writes.push({ at: this.clock(), bytes: b.length });
  }
  async read() { return this.blob; }
}

export type EntryType = 'note' | 'vjs-attempt' | 'request' | 'link' | 'deposit' | 'migration' | 'static' | 'static-detected' | 'self-key' | 'slot1' | 'claim-refund' | 'inflow' | 'received' | 'exited';

/** When a pending entry may be cleared. */
export type ClearRule =
  | { kind: 'after-slot'; slot: number } // a VJS attempt: past its t_hi
  | { kind: 'after-block-height'; height: number } // a deposit: past its blockhash validity
  | { kind: 'until-paid' } // request and link secrets
  | { kind: 'never' }; // static addresses; migrations follow their own rule

export interface VaultEntry {
  id: string;
  type: EntryType;
  status: 'pending' | 'confirmed';
  /** value this entry opens (0 for a request) */
  value: string;
  createdAt: number;
  clear: ClearRule;
  /** migration only: the v1 note is spent and a v2 leaf for X was found */
  migrationDone?: boolean;
  data: Record<string, string>;
}

export class BackupWriteError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'BackupWriteError';
  }
}

export const ONLINE_COPY_BYTES = 1 << 20;

export interface BackupState {
  backedLamports: bigint;
  unbackedLamports: bigint;
  notInOnlineCopyLamports: bigint;
  lastBackupAt: number | null;
  warning: boolean;
  blockNewNotes: boolean;
}

function enc(o: unknown): Uint8Array {
  return utf8(JSON.stringify(o));
}
function dec<T>(b: Uint8Array): T {
  return JSON.parse(new TextDecoder().decode(b)) as T;
}

export function sealBackup(bk: Uint8Array, plain: Uint8Array, rng: Csprng): Uint8Array {
  const nonce = randomBytes(rng, 24);
  return concat(nonce, xchacha20poly1305(bk, nonce, utf8('P01/v2/backup')).encrypt(plain));
}

export function openBackup(bk: Uint8Array, blob: Uint8Array): Uint8Array {
  return xchacha20poly1305(bk, blob.subarray(0, 24), utf8('P01/v2/backup')).decrypt(blob.subarray(24));
}

/**
 * hardening 2026-10-19 (vaultids, plan review B1): a row of the store is named `v2h:` and 16 bytes of
 * HMAC-SHA256(k_id, id), k_id = HKDF(vaultKey, "P01/v2/vault-id"), never by the id: an id is an on-chain identifier (a
 * deposit's X, a note's cm, an exit's nf_1, a key), so a dump of the browser's storage without the words named the
 * device's activity. The id stays in the sealed body. 152598c2 and before named a row `v2e:<id>`: load() moves it.
 */
const ROW = 'v2h:';
const LEGACY_ROW = 'v2e:';

/** A row of the vault in the store, either name (restoreInto wipes them). */
export const isVaultRow = (k: string): boolean => k.startsWith(ROW) || k.startsWith(LEGACY_ROW);

/**
 * A row's sealed body: the entry and, while the row 152598c2 wrote for it may still be in the store, a digest of that
 * old row as it was copied (load() tells a leftover of the move from an old row a tab of that version wrote again).
 */
interface Row {
  e: VaultEntry;
  from?: string;
}

const rowDigest = (b: Uint8Array) => toHex(sha256(b).subarray(0, 16));
const vaultKeyOf = (bk: Uint8Array) => hkdf(sha256, bk, new Uint8Array(0), utf8('P01/v2/vault'), 32);
const idKeyOf = (vaultKey: Uint8Array) => hkdf(sha256, vaultKey, new Uint8Array(0), utf8('P01/v2/vault-id'), 32);
const rowOf = (idKey: Uint8Array, id: string) => ROW + toHex(hmac(sha256, idKey, utf8(id)).subarray(0, 16));

/** The name of an entry's row in the store under the backup key `bk` (what a test or a tool looks for). */
export const vaultRowKey = (bk: Uint8Array, id: string): string => rowOf(idKeyOf(vaultKeyOf(bk)), id);

export class Vault {
  private entries = new Map<string, VaultEntry>();
  /** entry id -> medium ids holding it */
  private onMedia = new Map<string, Set<string>>();
  private inOnline = new Set<string>();
  private lastBackupAt: number | null = null;
  private restoreOk = new Set<string>();
  private readonly vaultKey: Uint8Array;
  private readonly idKey: Uint8Array;
  /** entry id -> digest of its 152598c2 row, while that row may still be in the store (its move not finished) */
  private legacyFrom = new Map<string, string>();

  constructor(
    private readonly store: KeyValueStore,
    private readonly media: BackupMedium[],
    private readonly bk: Uint8Array,
    private readonly rng: Csprng,
    readonly mode: 'everlasting' | 'recoverable',
    private readonly clock: () => number = () => Date.now(),
  ) {
    this.vaultKey = vaultKeyOf(bk);
    this.idKey = idKeyOf(this.vaultKey);
  }

  localMedia(): BackupMedium[] {
    return this.media.filter((m) => m.kind === 'local');
  }

  private rowKey(id: string): string {
    return rowOf(this.idKey, id);
  }

  private async putRow(e: VaultEntry): Promise<void> {
    const from = this.legacyFrom.get(e.id);
    await this.store.put(this.rowKey(e.id), sealBackup(this.vaultKey, enc(from ? { e, from } : { e }), this.rng));
  }

  private async dropRow(id: string): Promise<void> {
    if (this.legacyFrom.has(id)) {
      await this.store.delete(LEGACY_ROW + id);
      this.legacyFrom.delete(id);
    }
    await this.store.delete(this.rowKey(id));
  }

  /**
   * Every row is opened before anything is written (a row of another vault key throws: a restore with other words
   * changes nothing). Then each 152598c2 row is moved: written under its new name, then deleted. A crash between the
   * two leaves both rows: the moved copy stands when it was copied from that very old row (its later changes too),
   * else the old row is newer (a tab still on 152598c2 wrote it again) and is moved again. A write or a delete that
   * fails leaves both rows and marks the copy, and the next load finishes the move.
   */
  async load(): Promise<void> {
    const moved = new Map<string, Row>();
    const legacy: { key: string; e: VaultEntry; from: string }[] = [];
    for (const k of await this.store.keys()) {
      if (!isVaultRow(k)) continue;
      const b = await this.store.get(k);
      if (!b) continue;
      const plain = openBackup(this.vaultKey, b);
      if (k.startsWith(ROW)) {
        const r = dec<Row>(plain);
        moved.set(r.e.id, r);
      } else legacy.push({ key: k, e: dec<VaultEntry>(plain), from: rowDigest(b) });
    }
    for (const r of moved.values()) this.entries.set(r.e.id, r.e);
    for (const l of legacy) {
      const id = l.e.id;
      this.legacyFrom.set(id, l.from);
      try {
        if (moved.get(id)?.from !== l.from) {
          this.entries.set(id, l.e);
          await this.putRow(l.e);
        }
        await this.store.delete(l.key);
        this.legacyFrom.delete(id);
      } catch {
        /* both rows stay, the copy marked: the next load finishes the move */
      }
    }
  }

  get(id: string): VaultEntry | undefined {
    return this.entries.get(id);
  }

  all(): VaultEntry[] {
    return [...this.entries.values()];
  }

  private snapshot(): Uint8Array {
    return enc({ v: 1, entries: this.all() });
  }

  /**
   * Write new secrets, marked pending, to the vault and to at least one local
   * medium (everlasting mode). Throws BackupWriteError, and leaves the vault as
   * it was, when no local medium accepted the write: the caller must not take
   * the irreversible step.
   */
  async writePending(news: Omit<VaultEntry, 'status' | 'createdAt'>[]): Promise<void> {
    // dupnote 2026-10-16: one entry per note, keyed by its commitment. A second entry of a note kept here (the change
    // written at the handoff as out:<cm>, found again by its self tag as note:<cm>) was counted twice by the balance and
    // paired with itself by the planner (nf_1 = nf_2, refused by the relayer)
    for (const n of news) {
      if (n.type !== 'note' || !n.data.cm) continue;
      const held = this.all().find((e) => e.type === 'note' && e.id !== n.id && e.data.cm === n.data.cm);
      if (held) throw new Error(`the vault already keeps this note as ${held.id}`);
    }
    const before = new Map(this.entries);
    const now = this.clock();
    for (const n of news) this.entries.set(n.id, { ...n, status: 'pending', createdAt: now });
    try {
      await this.flushLocal(news.map((n) => n.id));
      for (const n of news) await this.putRow(this.entries.get(n.id)!);
    } catch (e) {
      this.entries = before;
      for (const n of news) this.onMedia.delete(n.id);
      throw e instanceof BackupWriteError ? e : new BackupWriteError(String(e));
    }
  }

  /** Restore: entries read from a backup (restoreEntries) join this vault as they were; an entry already here is kept. */
  async importEntries(entries: VaultEntry[]): Promise<void> {
    for (const e of entries) {
      if (this.entries.has(e.id)) continue;
      this.entries.set(e.id, e);
      await this.putRow(e);
    }
  }

  /** Update an entry's data (attempt counters, R2 and R3) with the same write-before rule. */
  async update(id: string, patch: Partial<VaultEntry>): Promise<void> {
    const e = this.entries.get(id);
    if (!e) throw new Error(`no vault entry ${id}`);
    const prev = { ...e };
    const next = { ...e, ...patch, data: { ...e.data, ...(patch.data ?? {}) } };
    this.entries.set(id, next);
    try {
      await this.flushLocal([id]);
      await this.putRow(next);
    } catch (err) {
      this.entries.set(id, prev);
      throw err instanceof BackupWriteError ? err : new BackupWriteError(String(err));
    }
  }

  private async flushLocal(ids: string[]): Promise<void> {
    const locals = this.localMedia();
    if (this.mode === 'everlasting' && locals.length === 0) {
      throw new BackupWriteError('everlasting mode needs a local backup medium');
    }
    if (locals.length === 0) return; // recoverable mode: secrets are re-derived from ms
    const blob = sealBackup(this.bk, this.snapshot(), this.rng);
    let ok = 0;
    for (const m of locals) {
      try {
        await m.write(blob);
        ok += 1;
        for (const id of ids) {
          const s = this.onMedia.get(id) ?? new Set<string>();
          s.add(m.id);
          this.onMedia.set(id, s);
        }
        for (const id of this.entries.keys()) {
          const s = this.onMedia.get(id) ?? new Set<string>();
          s.add(m.id);
          this.onMedia.set(id, s);
        }
      } catch {
        /* another local medium may still take it */
      }
    }
    if (ok === 0) throw new BackupWriteError('no local backup medium accepted the write');
    this.lastBackupAt = this.clock();
  }

  /** The sync showed the note landed. */
  async confirm(id: string): Promise<void> {
    const e = this.entries.get(id);
    if (!e || e.status === 'confirmed') return;
    await this.update(id, { status: 'confirmed' });
  }

  /**
   * Clear pending entries that can no longer land. Migration entries stay while
   * migrationDone is false; static entries never go; requests until paid.
   */
  async clearExpired(currentSlot: number, blockHeight: number): Promise<string[]> {
    const cleared: string[] = [];
    for (const e of this.all()) {
      if (e.status !== 'pending') continue;
      if (e.type === 'static') continue;
      if (e.type === 'migration' && !e.migrationDone) continue;
      const c = e.clear;
      const gone =
        (c.kind === 'after-slot' && currentSlot > c.slot) ||
        (c.kind === 'after-block-height' && blockHeight > c.height);
      if (!gone) continue;
      this.entries.delete(e.id);
      await this.dropRow(e.id);
      cleared.push(e.id);
    }
    if (cleared.length) await this.flushLocal([]);
    return cleared;
  }

  /** Drop entries another entry now stands for (dupnote 2026-10-16: the second entry of a note, merged into the first). */
  async remove(ids: string[]): Promise<void> {
    const gone = ids.filter((id) => this.entries.has(id));
    if (!gone.length) return;
    for (const id of gone) {
      this.entries.delete(id);
      this.onMedia.delete(id);
      this.inOnline.delete(id);
      await this.dropRow(id);
    }
    await this.flushLocal([]);
  }

  async markPaid(id: string): Promise<void> {
    const e = this.entries.get(id);
    if (!e) return;
    if (e.clear.kind !== 'until-paid') throw new Error('not a request or link');
    this.entries.delete(id);
    await this.dropRow(id);
    await this.flushLocal([]);
  }

  /** (5) periodic restore test: read and decrypt the latest backup of each local medium. */
  async restoreTest(): Promise<{ medium: string; ok: boolean }[]> {
    const out: { medium: string; ok: boolean }[] = [];
    for (const m of this.localMedia()) {
      let ok = false;
      try {
        const b = await m.read();
        if (b) {
          // what the medium holds, read back: an entry counts as on it when the copy read back equals the entry now
          // (WP10 devnet finding: after a restart the in-memory record of this session's writes is empty)
          const snap = dec<{ entries: VaultEntry[] }>(openBackup(this.bk, b));
          const same = (x: VaultEntry, y: VaultEntry) => x.value === y.value && x.status === y.status && x.type === y.type && x.migrationDone === y.migrationDone && JSON.stringify(x.data) === JSON.stringify(y.data);
          const read = new Map(snap.entries.map((e) => [e.id, e]));
          ok = true;
          for (const [id, cur] of this.entries) {
            const got = read.get(id);
            if (got && same(got, cur)) {
              const s = this.onMedia.get(id) ?? new Set<string>();
              s.add(m.id);
              this.onMedia.set(id, s);
            } else {
              this.onMedia.get(id)?.delete(m.id);
              ok = false;
            }
          }
        }
      } catch {
        ok = false;
      }
      if (ok) this.restoreOk.add(m.id);
      else this.restoreOk.delete(m.id);
      out.push({ medium: m.id, ok });
    }
    return out;
  }

  /** The scheduled online copy: fixed size, called only by the fixed timer. */
  async onlineTick(): Promise<void> {
    const online = this.media.filter((m) => m.kind === 'online');
    if (!online.length) return;
    const plain = this.snapshot();
    if (plain.length > ONLINE_COPY_BYTES - 4) throw new Error('online copy larger than its fixed size');
    const padded = new Uint8Array(ONLINE_COPY_BYTES);
    new DataView(padded.buffer).setUint32(0, plain.length, true);
    padded.set(plain, 4);
    const blob = sealBackup(this.bk, padded, this.rng);
    for (const m of online) await m.write(blob);
    for (const id of this.entries.keys()) this.inOnline.add(id);
  }

  backupState(): BackupState {
    // recoverable mode with no local medium: every secret derives from ms, so the 24 words are the backup
    const derived = this.mode === 'recoverable' && this.localMedia().length === 0;
    let backed = 0n;
    let unbacked = 0n;
    let notOnline = 0n;
    let oldestUnbacked: number | null = null;
    for (const e of this.all()) {
      const v = atRisk(e);
      const media = this.onMedia.get(e.id);
      const isBacked = derived || (!!media && [...media].some((m) => this.restoreOk.has(m)));
      if (isBacked) backed += v;
      else {
        unbacked += v;
        if (v > 0n) oldestUnbacked = oldestUnbacked === null ? e.createdAt : Math.min(oldestUnbacked, e.createdAt);
      }
      if (!this.inOnline.has(e.id)) notOnline += v;
    }
    const now = this.clock();
    const warning = unbacked > BACKUP_WARN_LAMPORTS || (oldestUnbacked !== null && now - oldestUnbacked > BACKUP_WARN_SECONDS * 1000);
    return {
      backedLamports: backed,
      unbackedLamports: unbacked,
      notInOnlineCopyLamports: notOnline,
      lastBackupAt: this.lastBackupAt,
      warning,
      blockNewNotes: unbacked > BACKUP_BLOCK_LAMPORTS,
    };
  }
}

/**
 * What a lost device would lose with this entry (production 2026-10-07): a request holds nothing until it is paid (the
 * payment becomes a note of its own), a landed deposit or migration is carried by its note, and a spent note holds
 * nothing any more. Summing every entry's value counted a request's asked amount and every landed deposit twice.
 */
function atRisk(e: VaultEntry): bigint {
  if (e.type === 'request') return 0n;
  if ((e.type === 'deposit' || e.type === 'migration') && e.data.noteId) return 0n;
  // a deposit the wallet refused to sign was never broadcast: it holds no money (wallet/core.ts deposit)
  if (e.type === 'deposit' && e.data.notSentAt) return 0n;
  if (e.type === 'note' && e.data.spent === '1') return 0n;
  return BigInt(e.value);
}

/** Restore: the entries of a backup blob under bk (the 24 words give bk). */
export function restoreEntries(bk: Uint8Array, blob: Uint8Array): VaultEntry[] {
  const plain = openBackup(bk, blob);
  // the online copy is padded: u32 length then the snapshot
  if (plain.length === ONLINE_COPY_BYTES) {
    const n = new DataView(plain.buffer, plain.byteOffset).getUint32(0, true);
    return dec<{ entries: VaultEntry[] }>(plain.subarray(4, 4 + n)).entries;
  }
  return dec<{ entries: VaultEntry[] }>(plain).entries;
}
