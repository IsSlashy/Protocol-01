/**
 * WP10c durable worker: a KeyValueStore on disk (one file per key, written to a temporary name then renamed, so a
 * killed process leaves either the old value or the new one). Holds the accepted jobs and the discreet sends of the
 * relayer worker; on Railway it sits on the service's volume. Node only.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KeyValueStore } from '../vault';

const enc = (k: string) => Buffer.from(k, 'utf8').toString('hex');
const dec = (f: string) => Buffer.from(f, 'hex').toString('utf8');

export class FileStore implements KeyValueStore {
  constructor(readonly dir: string) { mkdirSync(dir, { recursive: true }); }
  async get(k: string) {
    try { return new Uint8Array(readFileSync(join(this.dir, enc(k)))); } catch { return undefined; }
  }
  async put(k: string, v: Uint8Array) {
    const f = join(this.dir, enc(k));
    writeFileSync(`${f}.tmp`, v);
    renameSync(`${f}.tmp`, f);
  }
  async delete(k: string) { rmSync(join(this.dir, enc(k)), { force: true }); }
  /** verify9-2026-10-18: a value's length without reading it (the catch-up counts the whole windows of a volume) */
  async size(k: string) {
    try { return statSync(join(this.dir, enc(k))).size; } catch { return undefined; }
  }
  async keys() { return readdirSync(this.dir).filter((f) => !f.endsWith('.tmp') && /^[0-9a-f]+$/.test(f)).map(dec); }
}
