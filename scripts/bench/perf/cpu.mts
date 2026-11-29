/**
 * perf-2026-10-10 (lane SPEED): the worker's CPU-bound steps of one relayed flow, timed one by one on real devnet data
 * (no transaction is sent). Run natively and inside Docker with --cpus 0.25 / 1 to see which step the CPU cap
 * stretches. Reads: the local mirror's windows (--mirror), one held padded body (--body), the devnet chain (accounts).
 *
 *   cpu.mts --mirror http://127.0.0.1:8790 --body <file.bin> --n 5 [--out <json>]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { Keypair, PublicKey } from '@solana/web3.js';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { args, loadKey, rpcUrl } from '../wp10/common.mts';
import { Connection } from '@solana/web3.js';
import { readPoolAccounts } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import { NoteHashes } from '../../../packages/pool-core/src/hashes.ts';
import { PoolReplica } from '../../../packages/pool-core/src/sync.ts';
import { httpMirror } from '../../../packages/pool-core/src/transport/http.ts';
import { decodeSubmission } from '../../../packages/pool-core/src/relayer/submission.ts';
import { decodeStatement, bufferPayload } from '../../../packages/pool-core/src/vjs.ts';
import { nfModelOf } from '../../../packages/pool-core/src/relayer/service.ts';
import { stagePayload } from '../../../packages/pool-core/src/chain/nft.ts';
import { planFlow } from '../../../packages/pool-core/src/chain/flow.ts';
import { compileV1, encodeV1 } from '../../../packages/pool-core/src/chain/txv1.ts';
import { PROFILE_V48 } from '../../../packages/pool-core/src/constants.ts';
import { ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { Transaction } from '@solana/web3.js';

const a = args();
const n = Number(a.n ?? 5);
const out: Record<string, number[] | number | string> = { node: process.version };
const time = async <T>(name: string, f: () => T | Promise<T>): Promise<T> => {
  const t = performance.now();
  const r = await f();
  ((out[name] ??= []) as number[]).push(Math.round((performance.now() - t) * 10) / 10);
  return r;
};

const w = await time('wasmLoad', () => loadV2WasmInline());
const body = new Uint8Array(readFileSync(a.body));
// the held bodies were proven for the relayer key that served them (--submitter-key): verify binds it
const signer = a['submitter-key'] ? loadKey(a['submitter-key']) : Keypair.generate();
const submitter = signer.publicKey.toBytes();
const conn = new Connection(rpcUrl(), 'confirmed');
const realPa = await readPoolAccounts(conn, 0n);
const fetchLike = async (url: string) => { const r = await fetch(url); return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() }; };
const mirror = httpMirror(a.mirror, fetchLike as never);
const replica = new PoolReplica(new NoteHashes(w));
// the windows are fetched once (network), then applied (CPU): only the apply is timed
const last = await mirror.lastCompletedEpoch();
const wins: Uint8Array[] = [];
for (let e = 0n; e <= last; e++) wins.push(await mirror.window(e));
await time('replicaApplyAll', () => { for (const b of wins) replica.apply(b); });
out.epochs = wins.length;
out.vjsEvents = replica.events.filter((e) => e.kind === 'vjs').length;
const sub = decodeSubmission(body);
const st = decodeStatement(sub.statement);
const g = Number(st.g);
out.g = g;
for (let i = 0; i < n; i++) {
  await time('decode', () => decodeStatement(decodeSubmission(body).statement));
  out.verifyOk = String(w.vjs_verify(sub.proof, sub.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V48));
  await time('verifyProof', () => w.vjs_verify(sub.proof, sub.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V48));
  await time('digest', () => w.vjs_digest(sub.proof, sub.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V48));
  const model = await time('nfModelOf', () => nfModelOf(replica, g));
  out.leaves = model.leaves.length;
  // the statement's nullifiers are already spent on chain for a held body that landed: use two fresh values
  const nf1 = new Uint8Array(32).map(() => Math.floor(Math.random() * 256));
  const nf2 = new Uint8Array(32).map(() => Math.floor(Math.random() * 256));
  const stage = await time('stagePayload', () => stagePayload(sub.statement, 1n, model, nf1, nf2));
  const buffer = Keypair.generate().publicKey;
  const plan = await time('planFlow', () => {
    return planFlow({ submitter: signer.publicKey, buffer, payload: bufferPayload(sub.proof, sub.records), statement: sub.statement, digest: w.vjs_digest(sub.proof, sub.statement, ZK_SHIELDED.toBytes(), submitter, PROFILE_V48), pa: realPa, g, recipient: new PublicKey(sub.recipient), stage, reservations: [Keypair.generate().publicKey, Keypair.generate().publicKey] });
  });
  if (plan) {
    const lt = { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1 };
    await time('sign59', () => {
      for (const ixs of [...plan.chunks, ...plan.verify, plan.aggregate, ...plan.pool]) {
        try {
          const tx = new Transaction({ feePayer: signer.publicKey, blockhash: lt.blockhash, lastValidBlockHeight: 1 }).add(...ixs);
          tx.sign(signer); tx.serialize();
        } catch {
          const { messageBytes, signers } = compileV1(ixs, signer.publicKey, lt);
          const k = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(signer.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
          encodeV1(messageBytes, signers, () => new Uint8Array(edSign(null, messageBytes, k)));
        }
      }
    });
  }
}
const med = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
const summary: Record<string, unknown> = {};
for (const [k, v] of Object.entries(out)) summary[k] = Array.isArray(v) ? { median: med(v), all: v } : v;
console.log(JSON.stringify(summary));
if (a.out) writeFileSync(a.out, JSON.stringify(summary, null, 1));
process.exit(0);
