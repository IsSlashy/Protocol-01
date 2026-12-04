// Release signing for Styx deliveries: one manifest of SHA-512 digests, signed twice.
// Ed25519 is the signature every tool can check today. SLH-DSA-SHA2-256s (FIPS 205) is hash-based and stateless:
// it has no counter to protect, and it does not rest on elliptic curves. A delivery is accepted only when BOTH verify.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { slh_dsa_sha2_256s } from '@noble/post-quantum/slh-dsa.js';

export const MANIFEST_VERSION = 1;
const DOMAIN = new TextEncoder().encode('styx-release-manifest/v1\0');
const hex = (b) => Buffer.from(b).toString('hex');
const unhex = (s) => { if (typeof s !== 'string' || !/^([0-9a-f]{2})*$/.test(s)) throw new Error('not lowercase hex'); return new Uint8Array(Buffer.from(s, 'hex')); };
export const sha512File = (path) => createHash('sha512').update(readFileSync(path)).digest('hex');
export const fingerprint = (publicKey) => createHash('sha256').update(publicKey).digest('hex').slice(0, 32);

/** The manifest of a set of files: names (no directories), sizes and SHA-512, sorted by name. `label` and `created` are the caller's. */
export function buildManifest(paths, label, created) {
  const files = paths.map((p) => ({ name: basename(p), bytes: statSync(p).size, sha512: sha512File(p) })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (let i = 1; i < files.length; i++) if (files[i].name === files[i - 1].name) throw new Error(`two files named ${files[i].name}`);
  if (!files.length) throw new Error('no file to sign');
  return { v: MANIFEST_VERSION, label, created, files };
}

/** The exact bytes that are signed and shipped: fixed key order, two-space indent, one trailing newline. */
export function manifestBytes(m) {
  const ordered = { v: m.v, label: m.label, created: m.created, files: m.files.map((f) => ({ name: f.name, bytes: f.bytes, sha512: f.sha512 })) };
  return new TextEncoder().encode(JSON.stringify(ordered, null, 2) + '\n');
}
const message = (bytes) => { const m = new Uint8Array(DOMAIN.length + bytes.length); m.set(DOMAIN); m.set(bytes, DOMAIN.length); return m; };

export function generateKeys() {
  const ed = ed25519.keygen();
  const slh = slh_dsa_sha2_256s.keygen();
  return {
    secret: { ed25519: hex(ed.secretKey), slh_dsa_sha2_256s: hex(slh.secretKey) },
    public: { v: 1, ed25519: hex(ed.publicKey), slh_dsa_sha2_256s: hex(slh.publicKey), ids: { ed25519: fingerprint(ed.publicKey), slh_dsa_sha2_256s: fingerprint(slh.publicKey) } },
  };
}

/** The secret keys at rest: scrypt (N 2^15, r 8, p 1) then AES-256-GCM. The passphrase never touches the disk. */
export function sealSecret(secret, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 16) throw new Error('passphrase: at least 16 characters');
  const salt = randomBytes(16), nonce = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from('styx-release-key/v1'));
  const body = Buffer.concat([c.update(JSON.stringify(secret), 'utf8'), c.final()]);
  return { v: 1, kdf: 'scrypt-N32768-r8-p1', aead: 'aes-256-gcm', salt: hex(salt), nonce: hex(nonce), tag: hex(c.getAuthTag()), body: hex(body) };
}
export function openSecret(sealed, passphrase) {
  if (sealed?.v !== 1 || sealed.kdf !== 'scrypt-N32768-r8-p1' || sealed.aead !== 'aes-256-gcm') throw new Error('unknown key file format');
  const key = scryptSync(passphrase, unhex(sealed.salt), 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  const d = createDecipheriv('aes-256-gcm', key, unhex(sealed.nonce));
  d.setAAD(Buffer.from('styx-release-key/v1'));
  d.setAuthTag(unhex(sealed.tag));
  try { return JSON.parse(Buffer.concat([d.update(unhex(sealed.body)), d.final()]).toString('utf8')); } catch { throw new Error('wrong passphrase or damaged key file'); }
}

export function signManifest(bytes, secret) {
  const msg = message(bytes);
  const edSk = unhex(secret.ed25519), slhSk = unhex(secret.slh_dsa_sha2_256s);
  return {
    v: 1,
    manifest_sha512: createHash('sha512').update(bytes).digest('hex'),
    ed25519: { key: fingerprint(ed25519.getPublicKey(edSk)), sig: hex(ed25519.sign(msg, edSk)) },
    slh_dsa_sha2_256s: { key: fingerprint(slh_dsa_sha2_256s.getPublicKey(slhSk)), sig: hex(slh_dsa_sha2_256s.sign(msg, slhSk)) },
  };
}

/** Every reason a delivery is refused; an empty list means both signatures and every file check out. */
export function verifyDelivery(bytes, sig, pub, fileOf) {
  const why = [];
  const msg = message(bytes);
  let m;
  try { m = JSON.parse(new TextDecoder().decode(bytes)); } catch { return ['manifest is not JSON']; }
  if (m?.v !== MANIFEST_VERSION || !Array.isArray(m.files) || !m.files.length) return ['manifest shape'];
  if (Buffer.compare(Buffer.from(manifestBytes(m)), Buffer.from(bytes)) !== 0) why.push('manifest is not in its canonical form');
  if (sig?.v !== 1) return [...why, 'signature file shape'];
  let edOk = false, slhOk = false;
  try { edOk = ed25519.verify(unhex(sig.ed25519.sig), msg, unhex(pub.ed25519)); } catch { edOk = false; }
  try { slhOk = slh_dsa_sha2_256s.verify(unhex(sig.slh_dsa_sha2_256s.sig), msg, unhex(pub.slh_dsa_sha2_256s)); } catch { slhOk = false; }
  if (!edOk) why.push('Ed25519 signature does not verify');
  if (!slhOk) why.push('SLH-DSA signature does not verify');
  for (const f of m.files) {
    if (typeof f.name !== 'string' || f.name !== basename(f.name) || f.name.includes('..')) { why.push(`file name refused: ${String(f.name).slice(0, 60)}`); continue; }
    const got = fileOf(f.name);
    if (!got) why.push(`missing file: ${f.name}`);
    else if (got.bytes !== f.bytes || got.sha512 !== f.sha512) why.push(`file differs from the manifest: ${f.name}`);
  }
  return why;
}
