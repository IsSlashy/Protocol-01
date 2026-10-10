/** perf-2026-10-10 (lane SPEED): the CPU of one whole flow in the runner over an instant fake RPC (no network). */
import { Keypair } from '@solana/web3.js';
import { createChainRunner, type RpcLike } from '../../../packages/pool-core/src/relayer/runner.ts';
import { NfModel } from '../../../packages/pool-core/src/chain/nft.ts';
import { PROOF_BYTES_V48, RECORD_BYTES } from '../../../packages/pool-core/src/constants.ts';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../../../packages/pool-core/src/rng.ts';

const rpc: RpcLike = { name: 'a', latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }), sendRaw: async () => 'x', confirmed: async () => {} };
const r = createChainRunner({ rpcs: [rpc], signer: Keypair.generate(), bufferRentLamports: 1, digest: () => new Uint8Array(32), rowOf: async () => 3n, nfModel: async () => new NfModel(), rebroadcastMs: 0,
  pa: async () => ({ era: 0n, queue: Keypair.generate().publicKey, cptable: Keypair.generate().publicKey, nfTree: () => Keypair.generate().publicKey, currentTree: 0 }) });
const sub = () => { const statement = randomCanonicalLimbs(platformCsprng, 40); statement.fill(0, 21 * 8, 22 * 8); statement.fill(0, 28 * 8, 33 * 8); return { mode: 'immediate' as const, kind: 'real' as const, statement, proof: randomBytes(platformCsprng, PROOF_BYTES_V48), records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)] as [Uint8Array, Uint8Array], recipient: new Uint8Array(32) }; };
const xs: number[] = [];
for (let i = 0; i < 6; i++) { const t = performance.now(); await r.runFlow(sub(), { openNextTree: false, endpoints: [] }); xs.push(Math.round(performance.now() - t)); }
console.log(`flow CPU ms (instant RPC): ${xs.join(',')}`);
