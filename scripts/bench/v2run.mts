/**
 * v2 live flows for the WP10 latency gate (D-V19), devnet only.
 *
 *   # check arguments, programs and balances; send nothing
 *   HELIUS_API_KEY=... npx tsx scripts/bench/v2run.mts --dry-run --key <bench key path> --rpc-env HELIUS_API_KEY --plan "Helius Developer"
 *   # N deposits, then N internal payments through our relayer (--api-base) or an in-process relayer (--relayer-key)
 *   npx tsx scripts/bench/v2run.mts --flows deposit,payment-internal --n 30 --key <path> --rpc-env HELIUS_API_KEY \
 *     [--fanout-env VAR1,VAR2] (--api-base https://<deployment> | --relayer-key <path>) --plan "Helius Developer" --out <dir>
 *
 * Every sample records the real user time, the RPC-limit wait (429 answers,
 * backoff, pacing) and, for payments, the whole proving time and its part
 * after the click (proving starts once the payment is fully specified). The
 * key files are read by path and never printed; RPC keys are taken from the
 * named environment variables and never printed.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { reportFlow, reportLines, type V2Flow, type V2Sample } from './v2gate.mts';
import { connectionRpc, newMeter, type RateMeter } from '../../packages/pool-core/src/relayer/rpc.ts';
import { readPoolAccounts } from '../../packages/pool-core/src/relayer/chainView.ts';
import { pdas, vpDeposit, VERIFIER_V2, ZK_SHIELDED } from '../../packages/pool-core/src/chain/ix.ts';
import { bytesToFelts } from '../../packages/pool-core/src/felt.ts';

type Args = Record<string, string | boolean>;
function parse(argv: string[]): Args {
  const a: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) continue;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) a[k.slice(2)] = true; else { a[k.slice(2)] = v; i++; }
  }
  return a;
}

const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

export function heliusUrl(envName: string): string {
  const key = process.env[envName];
  if (!key) throw new Error(`environment variable ${envName} is not set`);
  return `https://devnet.helius-rpc.com/?api-key=${key}`;
}

export function loadKey(path: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8')) as number[]));
}

async function depositSample(conn: Connection, rpcSend: ReturnType<typeof connectionRpc>, meter: RateMeter, payer: Keypair, door: bigint): Promise<V2Sample> {
  const pa = await readPoolAccounts(conn, 0n);
  const x = bytesToFelts(Keypair.generate().publicKey.toBytes()).map((f) => f % 0xffffffff00000001n);
  const tx = new Transaction().add(...vpDeposit(payer.publicKey, pa, door, x));
  const life = await conn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = life.blockhash; tx.feePayer = payer.publicKey;
  const t0s = performance.now();
  tx.sign(payer);
  const signingMs = performance.now() - t0s;
  const before = { ...meter };
  const t0 = performance.now();
  const sig = await rpcSend.sendRaw(tx.serialize());
  await rpcSend.confirmed(sig);
  const userMs = performance.now() - t0;
  return { flow: 'deposit', userMs, rpcWaitMs: meter.waitMs - before.waitMs + meter.paceMs - before.paceMs, count429: meter.count429 - before.count429, signingMs };
}

async function main() {
  const a = parse(process.argv.slice(2));
  const rpcEnv = String(a['rpc-env'] ?? '');
  const plan = String(a.plan ?? '');
  if (!rpcEnv || !plan || !a.key) throw new Error('need --rpc-env <VAR> --plan "<RPC plan name>" --key <path>');
  const meter = newMeter();
  const rpc = connectionRpc('primary', heliusUrl(rpcEnv), () => meter);
  const conn = rpc.connection;
  if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
  const payer = loadKey(String(a.key));
  const checks = {
    payer: payer.publicKey.toBase58(),
    payerLamports: await conn.getBalance(payer.publicKey),
    verifierV2Deployed: !!(await conn.getAccountInfo(VERIFIER_V2)),
    poolProgram: !!(await conn.getAccountInfo(ZK_SHIELDED)),
    v2Config: !!(await conn.getAccountInfo(pdas.config(0n))),
  };
  console.log(JSON.stringify(checks));
  const flows = String(a.flows ?? 'deposit,payment-internal').split(',') as V2Flow[];
  const n = Number(a.n ?? 30);
  if (a['dry-run']) {
    console.log(`dry run: flows ${flows.join(', ')}, N ${n} each, RPC plan ${plan}; nothing sent`);
    if (!checks.verifierV2Deployed || !checks.v2Config) console.log('BLOCKED: the v2 programs are not on devnet yet');
    return;
  }
  if (!checks.verifierV2Deployed || !checks.v2Config) throw new Error('the v2 programs are not on devnet yet');
  const samples: V2Sample[] = [];
  for (const f of flows) {
    for (let i = 0; i < n; i++) {
      if (f === 'deposit') samples.push(await depositSample(conn, rpc, meter, payer, 5_000_000n));
      else throw new Error(`${f}: run through scripts/bench/v2pay.mts (wallet core + relayer); not in this file`);
    }
  }
  const lines = reportLines(plan, flows.map((f) => reportFlow(f, samples)));
  for (const l of lines) console.log(l);
  if (a.out) {
    mkdirSync(String(a.out), { recursive: true });
    writeFileSync(join(String(a.out), 'v2-samples.json'), JSON.stringify({ plan, samples }, null, 1));
  }
}

if (process.argv[1] && process.argv[1].endsWith('v2run.mts')) {
  main().catch((e) => { console.error((e as Error).message); process.exit(1); });
}
export { PublicKey };
