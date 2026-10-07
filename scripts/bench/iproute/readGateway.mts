/**
 * Founder 2026-10-07 point 86: a local OHTTP READ gateway, the worker's read path alone (server/node.ts with the read
 * route and no relayer), for a local site whose reads should be sealed end to end before the Railway worker carries
 * the read path. The site points at it with P01_V2_READ_GATEWAY_URL; everything else of the site still goes to its
 * worker. Devnet only. Key files are read by path and never printed; the RPC key comes from the environment.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/iproute/readGateway.mts --port 8795 --ohttp-secret-file <hex file> --pow-secret-file <hex file>
 *
 * It logs, once a minute, how many reads it answered and how many bytes went each way (no content, no address).
 */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { args, devnet, rpcUrl } from '../wp10/common.mts';
import { createGateway } from '../../../packages/pool-core/src/ohttp/index.ts';
import { createRelayerHttpServer } from '../../../packages/pool-core/src/server/node.ts';
import { createReadGuard, readRelayToken } from '../../../packages/pool-core/src/server/read.ts';
import { powSecretFromHex } from '../../../packages/pool-core/src/pow.ts';
import type { Relayer } from '../../../packages/pool-core/src/relayer/index.ts';

const a = args();
await devnet(a['rpc-env']); // refuses anything but devnet
const url = rpcUrl(a['rpc-env']);
const hex = readFileSync(a['ohttp-secret-file'], 'utf8').replace(/\s/g, '');
if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('the OHTTP secret file must hold 64 hex characters');
const gateway = await createGateway({ keyId: Number(a['key-id'] ?? '1') & 0xff, secretKey: Uint8Array.from(Buffer.from(hex, 'hex')), randomBytes: (n) => new Uint8Array(randomBytes(n)) });
const powSecret = a['pow-secret-file'] ? powSecretFromHex(readFileSync(a['pow-secret-file'], 'utf8').replace(/\s/g, '')) : null;
// this process runs no flow: any relayer call is a bug of the route table, refused loudly
const noRelayer = new Proxy({}, { get: () => () => { throw new Error('read gateway only: no relayer here'); } }) as unknown as Relayer;
let reads = 0;
let bytesIn = 0;
let bytesOut = 0;
const server = createRelayerHttpServer({
  relayer: noRelayer, submitterKey: new Uint8Array(32), gateway, ipMode: 'none', maxBodyBytes: 70_000,
  requestTimeoutMs: 10_000, headersTimeoutMs: 5_000, maxConnections: 256,
  read: {
    upstream: async (text) => {
      reads += 1;
      bytesIn += text.length;
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text, signal: AbortSignal.timeout(20_000) });
      const body = await res.text();
      bytesOut += body.length;
      return { status: res.status, body };
    },
    guard: createReadGuard({ perHour: 60_000, maxInFlight: 32 }),
    relayToken: powSecret ? readRelayToken(powSecret) : null,
  },
});
const port = Number(a.port ?? '8795');
server.listen(port, '127.0.0.1', () => console.log(`${new Date().toISOString()} read gateway on 127.0.0.1:${port} (relay token ${powSecret ? 'required' : 'off'})`));
setInterval(() => {
  console.log(`${new Date().toISOString()} reads ${reads} rpc-request-bytes ${bytesIn} rpc-response-bytes ${bytesOut}`);
}, 60_000).unref();
