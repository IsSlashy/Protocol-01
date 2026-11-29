import { isEnvelopeDenominationSol } from '@/lib/privacy/envelopeDenominations';
import { createNoteEncryptionAddress, decryptNote, encryptNote } from '@/lib/privacy/pool/noteCrypto';

// Separate both the address and plaintext domains from spendable V1 notes.
const ADDRESS_PREFIX = 'styx-test:';
const FRAGMENT_PREFIX = '#envelope-test=';
const DOMAIN = new TextEncoder().encode('STYX-ENVELOPE-TEST-1');

export function sampleAddress(seed: Uint8Array): string {
  return ADDRESS_PREFIX + createNoteEncryptionAddress(seed).slice('p01pq:'.length);
}

export function sealSample(address: string, amount: number): string {
  if (!isEnvelopeDenominationSol(amount) || !address.startsWith(ADDRESS_PREFIX) || address.length > 1700) {
    throw new Error('Invalid sample');
  }
  // The face value always occupies one byte. All denominations produce equally sized fragments.
  const payload = new Uint8Array(DOMAIN.length + 1);
  payload.set(DOMAIN);
  payload[DOMAIN.length] = amount;
  const encrypted = encryptNote('p01pq:' + address.slice(ADDRESS_PREFIX.length), payload);
  const encoded = encrypted.slice('p01enc1:'.length).replace(/\+/g, '-').replace(/\//g, '_');
  return FRAGMENT_PREFIX + encoded;
}

export function openSample(seed: Uint8Array, fragment: string): number {
  if (!fragment.startsWith(FRAGMENT_PREFIX) || fragment.length > 5000) throw new Error('Invalid sample link');
  const encoded = fragment.slice(FRAGMENT_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(encoded)) throw new Error('Invalid sample link');
  const plaintext = decryptNote(seed, 'p01enc1:' + encoded.replace(/-/g, '+').replace(/_/g, '/'));
  const amount = plaintext[DOMAIN.length];
  if (plaintext.length !== DOMAIN.length + 1 || !DOMAIN.every((byte, i) => plaintext[i] === byte)
    || !isEnvelopeDenominationSol(amount)) throw new Error('Invalid sample');
  return amount;
}

/** IndexedDB serializes the creation across tabs. A recipient can close the tab and reopen a link in their profile. */
export function recipientSeed(): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('styx-local-envelope-preview', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('identity');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('identity', 'readwrite');
      const store = tx.objectStore('identity');
      const get = store.get('recipient');
      let seed: Uint8Array;
      get.onsuccess = () => {
        if (get.result === undefined) {
          seed = crypto.getRandomValues(new Uint8Array(32));
          store.add(seed, 'recipient');
        } else if (get.result instanceof Uint8Array && get.result.length === 32) {
          seed = get.result;
        } else {
          tx.abort();
        }
      };
      tx.oncomplete = () => { db.close(); resolve(seed); };
      tx.onabort = () => { db.close(); reject(tx.error ?? new Error('Invalid recipient identity')); };
    };
  });
}
