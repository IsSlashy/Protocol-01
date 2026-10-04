/**
 * The client core's KeyValueStore (pool-core vault.ts) on IndexedDB, one object store per database. The vault seals
 * every entry itself; this layer only keeps bytes. Values may also be structured-clone objects (a file handle).
 */
import type { KeyValueStore } from "@protocol-01/pool-core";

const STORE = "kv";

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, err) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => err(r.error ?? new Error("indexedDB"));
  });
}

export function openDb(name: string, idb: IDBFactory = indexedDB): Promise<IDBDatabase> {
  const open = idb.open(name, 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE);
  };
  return req(open);
}

export interface RawStore extends KeyValueStore {
  getAny(key: string): Promise<unknown>;
  putAny(key: string, value: unknown): Promise<void>;
}

export function idbStore(name: string, idb?: IDBFactory): RawStore {
  let db: Promise<IDBDatabase> | null = null;
  const os = async (mode: IDBTransactionMode) => {
    db ??= openDb(name, idb);
    return (await db).transaction(STORE, mode).objectStore(STORE);
  };
  const getAny = async (k: string) => req((await os("readonly")).get(k)) as Promise<unknown>;
  const putAny = async (k: string, v: unknown) => void (await req((await os("readwrite")).put(v, k)));
  return {
    getAny,
    putAny,
    async get(k) {
      const v = await getAny(k);
      return v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : undefined;
    },
    put: (k, v) => putAny(k, v.slice()),
    async delete(k) {
      await req((await os("readwrite")).delete(k));
    },
    async keys() {
      return ((await req((await os("readonly")).getAllKeys())) as IDBValidKey[]).map(String);
    },
  };
}
