/**
 * WP10: create the value pool accounts of the SOL asset on devnet (era 0): queue, checkpoint table, config,
 * vault, fee pot, accumulator (vp_init_era with deposit_fee_bps and the devnet P_DELAY), tree 0 with its
 * nullifier tree, the address lookup table of the pool's static accounts, and N leased (protocol-owned) buffers.
 * Idempotent: a step whose account exists is skipped. Since D7 (2026-11-04) vp_init_era takes the commitment
 * SHA-256(tag || pause head || brake head) of two hash chains (chain/brake.ts pauseCommit); since D5, P_DELAY counts
 * in unix seconds (at most 2,592,000).
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/init.mts --authority <keypair> --pause-head-hex <64 hex> --brake-head-hex <64 hex> --fee-bps 100 \
 *     --delay 150 --claims 1 --rows 168 --buffers 2 --log <jsonl> --state <json out>
 */
import { writeFileSync } from 'node:fs';
import { AddressLookupTableProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { args, devnet, loadKey, send } from './common.mts';
import { fromHex32, pauseCommit } from '../../../packages/pool-core/src/chain/brake.ts';
import { createOwned, cptableBytes, launchParams, NFT_BYTES, QUEUE_BYTES, vpInitEra, vpOpenTree } from '../../../packages/pool-core/src/chain/admin.ts';
import { disc, pdas, poolLookupAddresses, VERIFIER_V2 } from '../../../packages/pool-core/src/chain/ix.ts';
import { readPoolAccounts } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { BUFFER_BYTES } from '../../../packages/pool-core/src/constants.ts';

const a = args();
const conn = await devnet(a['rpc-env']);
const auth = loadKey(a.authority);
const log = a.log;
const state: Record<string, unknown> = { authority: auth.publicKey.toBase58(), at: new Date().toISOString() };
const rent = (n: number) => conn.getMinimumBalanceForRentExemption(n);
const ERA = 0n;

if (!(await conn.getAccountInfo(pdas.config(ERA)))) {
  const rows = Number(a.rows ?? 168);
  // D7 (2026-11-04): vp_init_era takes the commitment to the heads of the pause chain and the brake chain
  const head = pauseCommit(fromHex32(a['pause-head-hex'] ?? ''), fromHex32(a['brake-head-hex'] ?? ''));
  const q = Keypair.generate(); const c = Keypair.generate();
  state.createQueueCpt = await send(conn, [createOwned(auth.publicKey, q.publicKey, QUEUE_BYTES, await rent(QUEUE_BYTES)), createOwned(auth.publicKey, c.publicKey, cptableBytes(rows), await rent(cptableBytes(rows)))], [auth, q, c], 'create queue and checkpoint table', log);
  const params = launchParams({ fixedEnvelopes: true, E: 750n, delay: BigInt(a.delay ?? 150), claims: BigInt(a.claims ?? 1) });
  state.initEra = await send(conn, [vpInitEra(auth.publicKey, ERA, params, head, rows, q.publicKey, c.publicKey, undefined, BigInt(a['fee-bps'] ?? 100))], [auth], 'vp_init_era', log);
  state.queue = q.publicKey.toBase58(); state.cptable = c.publicKey.toBase58();
}
if (!(await conn.getAccountInfo(pdas.tree(ERA, 0)))) {
  const n0 = Keypair.generate();
  state.createNft0 = await send(conn, [createOwned(auth.publicKey, n0.publicKey, NFT_BYTES, await rent(NFT_BYTES))], [auth, n0], 'create nullifier tree 0', log);
  state.openTree0 = await send(conn, [vpOpenTree(auth.publicKey, ERA, 0, n0.publicKey)], [auth], 'vp_open_tree 0', log);
  state.nfTree0 = n0.publicKey.toBase58();
}

if (a['alt'] !== '0' && !a['alt-address']) {
  const pa = await readPoolAccounts(conn, ERA);
  const addrs = poolLookupAddresses({ ...pa, nfTree: (g: number) => { try { return pa.nfTree(g); } catch { return PublicKey.default; } } });
  const slot = await conn.getSlot('finalized');
  const [create, alt] = AddressLookupTableProgram.createLookupTable({ authority: auth.publicKey, payer: auth.publicKey, recentSlot: slot });
  state.altCreate = await send(conn, [create], [auth], 'create address lookup table', log);
  state.altExtend = await send(conn, [AddressLookupTableProgram.extendLookupTable({ lookupTable: alt, authority: auth.publicKey, payer: auth.publicKey, addresses: addrs })], [auth], `extend lookup table (${addrs.length} addresses)`, log);
  state.alt = alt.toBase58(); state.altAddresses = addrs.length;
}

const nBuf = Number(a.buffers ?? 0);
const buffers: string[] = [];
for (let i = 0; i < nBuf; i++) {
  const b = Keypair.generate();
  const create = SystemProgram.createAccount({ fromPubkey: auth.publicKey, newAccountPubkey: b.publicKey, lamports: await rent(BUFFER_BYTES), space: BUFFER_BYTES, programId: VERIFIER_V2 });
  const init = new TransactionInstruction({
    programId: VERIFIER_V2,
    keys: [
      { pubkey: auth.publicKey, isSigner: true, isWritable: true }, { pubkey: b.publicKey, isSigner: true, isWritable: true },
      { pubkey: pdas.lease(b.publicKey), isSigner: false, isWritable: true }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(disc('init_pool_buffer')),
  });
  await send(conn, [create, init], [auth, b], `init_pool_buffer ${i}`, log);
  buffers.push(b.publicKey.toBase58());
}
state.leasedBuffers = buffers;
const cfg = await conn.getAccountInfo(pdas.config(ERA));
state.configBytes = cfg?.data.length; state.authorityLamports = await conn.getBalance(auth.publicKey);
if (a.state) writeFileSync(a.state, JSON.stringify(state, null, 1));
console.log(JSON.stringify({ ...state, createQueueCpt: undefined }, null, 1).slice(0, 2000));
