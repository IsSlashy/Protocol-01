/**
 * WP10 devnet operations, shared helpers. Devnet only: every entry point checks the genesis hash.
 * Key files are read by path and never printed; the RPC key is read from the named environment variable
 * and never printed. Every sent transaction is appended to the JSONL log named by --log (signature, CU, time).
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction, type Signer } from '@solana/web3.js';

export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

export function args(argv = process.argv.slice(2)): Record<string, string> {
  const a: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) a[argv[i].slice(2)] = '1'; else { a[argv[i].slice(2)] = v; i++; }
  }
  return a;
}

export function rpcUrl(envName = 'HELIUS_API_KEY'): string {
  if (envName === 'public-devnet') return 'https://api.devnet.solana.com';
  const k = process.env[envName];
  if (!k) throw new Error(`${envName} is not set`);
  return `https://devnet.helius-rpc.com/?api-key=${k}`;
}

export async function devnet(envName?: string): Promise<Connection> {
  const conn = new Connection(rpcUrl(envName), { commitment: 'confirmed' });
  if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
  return conn;
}

export function loadKey(path: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8')) as number[]));
}

export interface Sent { sig: string; cu: number | null; ms: number; slot: number }

/** Sends one legacy transaction at `confirmed`, then reads its CU; throws with the program logs on failure. */
export async function send(conn: Connection, ixs: TransactionInstruction[], signers: Signer[], what: string, log?: string): Promise<Sent> {
  const t0 = performance.now();
  const life = await conn.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: signers[0].publicKey, recentBlockhash: life.blockhash }).add(...ixs);
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 });
  const res = await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
  const ms = performance.now() - t0;
  let cu: number | null = null; let slot = 0; let logs: string[] = [];
  for (let i = 0; i < 10; i++) {
    const t = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (t) { cu = t.meta?.computeUnitsConsumed ?? null; slot = t.slot; logs = t.meta?.logMessages ?? []; break; }
    await new Promise((r) => setTimeout(r, 500));
  }
  const rec = { at: new Date().toISOString(), what, sig, ok: !res.value.err, cu, slot, ms: Math.round(ms), err: res.value.err ?? undefined };
  if (log) appendFileSync(log, JSON.stringify(rec) + '\n');
  if (res.value.err) throw new Error(`${what} failed ${sig}: ${JSON.stringify(res.value.err)}\n${logs.slice(-8).join('\n')}`);
  return { sig, cu, ms, slot };
}

export function pk(s: string): PublicKey { return new PublicKey(s); }
