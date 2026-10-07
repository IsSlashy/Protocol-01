import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createGateway, keyConfigPin } from '../../../packages/pool-core/src/ohttp/index.ts';
const hex = readFileSync(process.argv[2], 'utf8').trim();
const g = await createGateway({ keyId: 1, secretKey: Uint8Array.from(Buffer.from(hex, 'hex')), randomBytes: (n) => new Uint8Array(randomBytes(n)) });
const out = { keyId: 1, keyConfigHex: Buffer.from(g.config).toString('hex'), pin: keyConfigPin(g.config) };
writeFileSync(process.argv[3], JSON.stringify(out, null, 1));
console.log(JSON.stringify(out));
