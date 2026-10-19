// I2 2026-10-19, OHTTP gateway key rotation: a fresh X25519 gateway key with an id of its own. Writes <base>.txt (the
// secret, 64 hex, for the worker's P01_V2_OHTTP_SECRET_KEY; never printed) and <base>.public.json ({ keyId,
// keyConfigHex, pin }: the build's NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG and _KEY_PIN). Refuses to overwrite either file;
// prints the public part only.
//   npx tsx scripts/bench/launch/ohttpKeygen.mts <base path, no extension> <key id 0-255>
import { existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createGateway, keyConfigPin } from '../../../packages/pool-core/src/ohttp/index.ts';
const [base, idArg] = process.argv.slice(2);
if (!base || !/^\d{1,3}$/.test(idArg ?? '') || Number(idArg) > 255) { console.error('usage: ohttpKeygen.mts <base path> <key id 0-255>'); process.exit(2); }
for (const f of [`${base}.txt`, `${base}.public.json`]) if (existsSync(f)) { console.error(`${f} exists: nothing written`); process.exit(2); }
const keyId = Number(idArg);
const secret = new Uint8Array(randomBytes(32));
const g = await createGateway({ keyId, secretKey: secret, randomBytes: (n) => new Uint8Array(randomBytes(n)) });
const pub = { keyId, keyConfigHex: Buffer.from(g.config).toString('hex'), pin: keyConfigPin(g.config) };
writeFileSync(`${base}.txt`, Buffer.from(secret).toString('hex'), { flag: 'wx', mode: 0o600 });
writeFileSync(`${base}.public.json`, JSON.stringify(pub, null, 1), { flag: 'wx' });
secret.fill(0);
console.log(JSON.stringify(pub));
