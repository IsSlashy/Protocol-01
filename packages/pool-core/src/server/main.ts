/**
 * Standalone relayer and mirror process, apart from the Vercel site (founder
 * decision 2026-10-04 point 10 (e)): node --import tsx src/server/main.ts.
 * Environment: P01_V2_RELAYER_KEYPAIR_FILE (the relayer's own fee key only, a
 * Solana CLI keypair file, read once, never printed), P01_V2_RPC_URLS
 * (comma-separated fan-out list; each provider's terms of service are an open
 * item), P01_V2_ERA, P01_V2_FIRST_SLOT, P01_V2_EPOCH_SLOTS, P01_V2_ALT,
 * P01_V2_OHTTP_SECRET_KEY and P01_V2_OHTTP_KEY_ID (the gateway), P01_V2_LISTEN
 * (host:port, default 127.0.0.1:8787, so a Tor onion service or a reverse proxy
 * sits in front), P01_V2_IP_MODE ('none' by default: the socket address is never
 * read), and the abuse limits P01_V2_MAX_RUNNING, P01_V2_MAX_QUEUED,
 * P01_V2_FLOWS_PER_HOUR, P01_V2_FLOAT_LAMPORTS_PER_HOUR, P01_V2_FLOW_COST_LAMPORTS; P01_V2_SPARE_BUFFER=1 keeps
 * one per-flow buffer made ahead (WP10b); the fixed budget P01_V2_BUDGET_LAMPORTS (default 16 SOL),
 * P01_V2_MAX_LOSS_LAMPORTS (default 1 SOL; the stop-loss is their difference, on by default, read from the chain),
 * P01_V2_STOP_LOSS_LAMPORTS (overrides it), P01_V2_FLOOR_LAMPORTS, P01_V2_LOSS_LAMPORTS_PER_DAY, P01_V2_BUDGET_WAIT_MS.
 * It logs no IP and no submission content.
 */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { createService, PER_FLOW_BUFFER_RENT } from '../relayer/service';
import { createGateway } from '../ohttp/index';
import { SUBMISSION_BYTES } from '../relayer/submission';
import { createRelayerHttpServer } from './node';
import { budgetFromEnv, type AbuseConfig } from '../relayer/guards';

function num(name: string): number | undefined {
  const v = process.env[name]?.trim();
  return v ? Number(v) : undefined;
}

export async function main(): Promise<void> {
  const file = process.env.P01_V2_RELAYER_KEYPAIR_FILE?.trim();
  const urls = (process.env.P01_V2_RPC_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!file || urls.length === 0) throw new Error('P01_V2_RELAYER_KEYPAIR_FILE and P01_V2_RPC_URLS are required');
  const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file, 'utf8')) as number[]));
  const abuse: Partial<AbuseConfig> = {};
  if (num('P01_V2_MAX_RUNNING') !== undefined) abuse.maxRunning = num('P01_V2_MAX_RUNNING');
  if (num('P01_V2_MAX_QUEUED') !== undefined) abuse.maxQueued = num('P01_V2_MAX_QUEUED');
  if (num('P01_V2_FLOWS_PER_HOUR') !== undefined) abuse.flowsPerHour = num('P01_V2_FLOWS_PER_HOUR');
  if (process.env.P01_V2_FLOAT_LAMPORTS_PER_HOUR) abuse.floatLamportsPerHour = BigInt(process.env.P01_V2_FLOAT_LAMPORTS_PER_HOUR.trim());
  if (process.env.P01_V2_FLOW_COST_LAMPORTS) abuse.flowCostLamports = BigInt(process.env.P01_V2_FLOW_COST_LAMPORTS.trim());
  if (process.env.P01_V2_LOSS_LAMPORTS_PER_DAY) abuse.lossLamportsPerDay = BigInt(process.env.P01_V2_LOSS_LAMPORTS_PER_DAY.trim());
  const svc = createService({
    rpcUrls: urls, signer, era: BigInt(process.env.P01_V2_ERA ?? '0'), firstSlot: num('P01_V2_FIRST_SLOT') ?? 0,
    epochSlots: num('P01_V2_EPOCH_SLOTS') ?? 750, bufferRentLamports: PER_FLOW_BUFFER_RENT,
    altAddress: process.env.P01_V2_ALT ? new PublicKey(process.env.P01_V2_ALT.trim()) : undefined, abuse,
    spareBuffer: process.env.P01_V2_SPARE_BUFFER === '1', // WP10b: one buffer made ahead (long-running relayer only)
    stageCommitment: process.env.P01_V2_STAGE_COMMITMENT === 'processed' ? 'processed' : undefined,
    log: (l) => console.log(l),
    // one fixed budget (founder 2026-10-05): the floor kept free, the stop-loss (on by default), the longest wait
    budget: budgetFromEnv(process.env),
  });
  // a stop (redeploy, scale-down) gives the spare buffer's rent back; the reaper of the next start covers a kill
  process.once('SIGTERM', () => { svc.stop(); void svc.closeSpare().catch(() => {}).finally(() => process.exit(0)); });
  const hex = process.env.P01_V2_OHTTP_SECRET_KEY?.trim() ?? '';
  const gateway = /^[0-9a-fA-F]{64}$/.test(hex)
    ? await createGateway({ keyId: (num('P01_V2_OHTTP_KEY_ID') ?? 1) & 0xff, secretKey: Uint8Array.from(Buffer.from(hex, 'hex')), randomBytes: (n) => new Uint8Array(randomBytes(n)) })
    : undefined;
  const [host, port] = (process.env.P01_V2_LISTEN ?? '127.0.0.1:8787').split(':');
  const server = createRelayerHttpServer({
    relayer: svc.relayer, mirror: svc.mirror, gateway, submitterKey: svc.submitter,
    ipMode: process.env.P01_V2_IP_MODE === 'socket' ? 'socket' : 'none',
    maxBodyBytes: SUBMISSION_BYTES + 4_096, requestTimeoutMs: 10_000, headersTimeoutMs: 5_000, maxConnections: 1_024,
  });
  server.listen(Number(port), host, () => console.log(`v2 relayer listening on ${host}:${port}`));
}

if (process.argv[1] && /main\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => { console.error(`v2 relayer: ${(e as Error).message}`); process.exit(1); });
}
