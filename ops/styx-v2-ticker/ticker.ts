/**
 * Railway service "styx-v2-ticker" (founder point 42.4, WP10b): the standalone v2 relayer process
 * (packages/pool-core/src/server/main.ts) kept running, so its built-in ticker releases the stored discreet
 * submissions every 2 s (createService tickMs 2,000). DEVNET ONLY. Not the Tor gateway, not the v1 relayer.
 *
 * Environment (Railway variables): P01_V2_RELAYER_SECRET_KEY (JSON byte array of this service's own devnet fee
 * key; written once to a 0600 file in the container, never printed), P01_V2_RPC_URLS, P01_V2_FIRST_SLOT,
 * P01_V2_ALT, P01_V2_LISTEN (0.0.0.0:<PORT>). Every minute it logs its own resource use (rss, heap, CPU share)
 * so the bill can be estimated from measurements; it logs no IP and no submission content.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../packages/pool-core/src/server/main';

const raw = process.env.P01_V2_RELAYER_SECRET_KEY?.trim();
if (!raw) { console.error('P01_V2_RELAYER_SECRET_KEY is required'); process.exit(1); }
const dir = mkdtempSync(join(tmpdir(), 'ticker-'));
const file = join(dir, 'relayer.json');
writeFileSync(file, raw, { mode: 0o600 });
delete process.env.P01_V2_RELAYER_SECRET_KEY;
process.env.P01_V2_RELAYER_KEYPAIR_FILE = file;
if (!process.env.P01_V2_LISTEN && process.env.PORT) process.env.P01_V2_LISTEN = `0.0.0.0:${process.env.PORT}`;

let last = process.cpuUsage();
let lastAt = process.hrtime.bigint();
setInterval(() => {
  const now = process.hrtime.bigint();
  const cpu = process.cpuUsage(last);
  const wallUs = Number(now - lastAt) / 1_000;
  const m = process.memoryUsage();
  console.log(`usage rss_mb=${(m.rss / 2 ** 20).toFixed(1)} heap_mb=${(m.heapUsed / 2 ** 20).toFixed(1)} cpu_share=${((cpu.user + cpu.system) / wallUs).toFixed(4)}`);
  last = process.cpuUsage(); lastAt = now;
}, 60_000).unref();

main().catch((e) => { console.error(`ticker: ${(e as Error).message}`); process.exit(1); });
