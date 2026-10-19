import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createGateway, keyConfigPin } from '../../../packages/pool-core/src/ohttp/index.ts';
// the public config of a gateway key: <secret file> <out json> [key id, 1 by default; I2 rotation: the new key's id]
const hex = readFileSync(process.argv[2], 'utf8').trim();
const keyId = process.argv[4] ? Number(process.argv[4]) & 0xff : 1;
const g = await createGateway({ keyId, secretKey: Uint8Array.from(Buffer.from(hex, 'hex')), randomBytes: (n) => new Uint8Array(randomBytes(n)) });
const out = { keyId, keyConfigHex: Buffer.from(g.config).toString('hex'), pin: keyConfigPin(g.config) };
writeFileSync(process.argv[3], JSON.stringify(out, null, 1));
console.log(JSON.stringify(out));
