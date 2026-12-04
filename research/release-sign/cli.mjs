#!/usr/bin/env node
// keygen <out-dir> | sign <key.sealed.json> <label> <file...> | verify <keys.pub.json> <dir>
// The passphrase comes from STYX_RELEASE_PASSPHRASE. Run keygen and sign on a machine you trust with the key.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildManifest, generateKeys, manifestBytes, openSecret, sealSecret, sha512File, signManifest, verifyDelivery } from './lib.mjs';

const [cmd, ...a] = process.argv.slice(2);
const pass = () => { const p = process.env.STYX_RELEASE_PASSPHRASE; if (!p) throw new Error('set STYX_RELEASE_PASSPHRASE'); return p; };
try {
  if (cmd === 'keygen' && a.length === 1) {
    const sealed = join(a[0], 'release-key.sealed.json'), pubPath = join(a[0], 'release-keys.pub.json');
    if (existsSync(sealed) || existsSync(pubPath)) throw new Error('a key already exists there: not overwritten');
    mkdirSync(a[0], { recursive: true });
    const k = generateKeys();
    writeFileSync(sealed, JSON.stringify(sealSecret(k.secret, pass()), null, 2) + '\n', { mode: 0o600 });
    writeFileSync(pubPath, JSON.stringify(k.public, null, 2) + '\n');
    console.log(`public keys: ${pubPath}\nkey ids: ed25519 ${k.public.ids.ed25519}, slh-dsa ${k.public.ids.slh_dsa_sha2_256s}`);
  } else if (cmd === 'sign' && a.length >= 3) {
    const [keyFile, label, ...files] = a;
    const secret = openSecret(JSON.parse(readFileSync(keyFile, 'utf8')), pass());
    const bytes = manifestBytes(buildManifest(files, label, new Date().toISOString()));
    const out = dirname(files[0]);
    writeFileSync(join(out, 'MANIFEST.json'), bytes);
    writeFileSync(join(out, 'MANIFEST.sig.json'), JSON.stringify(signManifest(bytes, secret), null, 2) + '\n');
    console.log(`signed ${files.length} file(s): ${join(out, 'MANIFEST.json')}`);
  } else if (cmd === 'verify' && a.length === 2) {
    const [pubFile, dir] = a;
    const why = verifyDelivery(
      new Uint8Array(readFileSync(join(dir, 'MANIFEST.json'))),
      JSON.parse(readFileSync(join(dir, 'MANIFEST.sig.json'), 'utf8')),
      JSON.parse(readFileSync(pubFile, 'utf8')),
      (name) => { const p = join(dir, name); return existsSync(p) ? { bytes: statSync(p).size, sha512: sha512File(p) } : null; },
    );
    if (why.length) { for (const w of why) console.error(`REFUSED: ${w}`); process.exit(1); }
    console.log('OK: both signatures verify and every file matches the manifest');
  } else {
    console.error('usage: keygen <out-dir> | sign <key.sealed.json> <label> <file...> | verify <keys.pub.json> <dir>');
    process.exit(2);
  }
} catch (e) { console.error(`error: ${e.message}`); process.exit(1); }
