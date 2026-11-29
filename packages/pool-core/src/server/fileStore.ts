/**
 * WP10c durable worker: a KeyValueStore on disk (one file per key, written to a temporary name then renamed, so a
 * killed process leaves either the old value or the new one). Holds the accepted jobs and the discreet sends of the
 * relayer worker; on Railway it sits on the service's volume. Node only.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { KeyValueStore } from '../vault';

const enc = (k: string) => Buffer.from(k, 'utf8').toString('hex');
const dec = (f: string) => Buffer.from(f, 'hex').toString('utf8');

export class FileStore implements KeyValueStore {
  constructor(readonly dir: string, private readonly strictReads = false) { mkdirSync(dir, { recursive: true }); }
  async get(k: string) {
    try { return new Uint8Array(readFileSync(join(this.dir, enc(k)))); }
    catch (error) {
      if (this.strictReads && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  }
  async put(k: string, v: Uint8Array) {
    const f = join(this.dir, enc(k));
    // run2 relayer review (2026-11-09): the bytes are on the disk before the rename (the pool-transaction journal must
    // be there before its transaction can reach the chain, on a host crash too, not only on a killed process)
    const fd = openSync(`${f}.tmp`, 'w');
    try {
      for (let at = 0; at < v.length;) at += writeSync(fd, v, at, v.length - at);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(`${f}.tmp`, f);
  }
  async delete(k: string) { rmSync(join(this.dir, enc(k)), { force: true }); }
  /** verify9-2026-10-18: a value's length without reading it (the catch-up counts the whole windows of a volume) */
  async size(k: string) {
    try { return statSync(join(this.dir, enc(k))).size; } catch { return undefined; }
  }
  async keys() { return readdirSync(this.dir).filter((f) => !f.endsWith('.tmp') && /^[0-9a-f]+$/.test(f)).map(dec); }
}
