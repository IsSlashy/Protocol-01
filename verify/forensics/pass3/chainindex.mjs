/**
 * Forensics pass 3: the PUBLIC index of every v2 pool transaction in a time range (no labels, no truth).
 *   node verify/forensics/pass3/chainindex.mjs --cfg <pass3-cfg.json> --rpc-env <VAR> --out <chain-index.json>
 * cfg: { keys: { zk, v2, ... }, infra: [...], snapshot, from: ISO, to: ISO }
 * Per transaction: kind (the instruction name), slot, time, fee payer, CU, deposit door, and for a VJS its
 * recipient, the recipient's balance change, its buffer, whether an Ed25519 check rides along, and its two
 * output records (from the buffer's last write_chunk; hex) so the body tests read the chain, not a log.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { rpcSource } from '../source.mjs';
import { anchorDisc, ED25519 } from '../model.mjs';
import { resolveRpcUrl } from '../../lib/rpc.mjs';

export const NAMES = ['close_operator_buffer', 'close_per_flow', 'init_buffer', 'init_operator_buffer', 'lease', 'release_lease', 'verify_fragment',
  'verify_phase2_part', 'vp_checkpoint', 'vp_config_apply', 'vp_config_propose', 'vp_deposit', 'vp_expire_reservation', 'vp_flush', 'vp_init_era',
  'vp_migrate_v1', 'vp_open_tree', 'vp_reserve', 'vp_stage_write', 'vp_sweep_migrate', 'vp_vjs', 'write_chunk'];
const BY_DISC = new Map(NAMES.map((n) => [anchorDisc(n), n]));
export const RECORD_BYTES = 1344; const CHUNKS = 46; const LAST_CHUNK_BYTES = 3552;
const VJS_RECIPIENT = 12; const VJS_BUFFER = 15;

export const ixName = (ix) => BY_DISC.get(Buffer.from(ix.data.subarray(0, 8)).toString('hex')) ?? null;

/** the two records of a flow: the tail of the last chunk written to its buffer (SPEC-DELTA 4.3) */
export function recordsFromChunk(data) {
  if (data.length < 13 || data[8] !== CHUNKS - 1) return null;
  const len = data[9] | (data[10] << 8) | (data[11] << 16) | (data[12] << 24);
  if (len !== LAST_CHUNK_BYTES || data.length !== 13 + len) return null;
  const tail = data.subarray(13 + len - 2 * RECORD_BYTES);
  return [Buffer.from(tail.subarray(0, RECORD_BYTES)).toString('hex'), Buffer.from(tail.subarray(RECORD_BYTES)).toString('hex'), createHash('sha256').update(tail).digest('hex')];
}

export function indexTx(t, programs) {
  const names = t.ixs.filter((ix) => programs.includes(ix.program)).map(ixName).filter(Boolean);
  const row = { sig: t.sig, slot: t.slot, time: t.time, ok: t.ok, feePayer: t.feePayer, signers: t.signers, kind: names.find((n) => n.startsWith('vp_')) ?? names[0] ?? 'other', ixs: names, cu: t.cu, cuLimit: t.cuLimit, cuPrice: t.cuPrice, nIxs: t.ixs.length, fee: t.fee, nKeys: t.keys.length, version: t.version };
  const dep = t.ixs.find((ix) => ixName(ix) === 'vp_deposit');
  if (dep) { row.door = Number(Buffer.from(dep.data).readBigUInt64LE(8)); row.x = Buffer.from(dep.data.subarray(16, 48)).toString('hex'); row.payerDelta = t.deltas?.[t.feePayer] ?? null; }
  const vjs = t.ixs.find((ix) => ixName(ix) === 'vp_vjs');
  if (vjs) {
    row.recipient = vjs.accounts[VJS_RECIPIENT]; row.buffer = vjs.accounts[VJS_BUFFER];
    row.recipientDelta = t.deltas?.[row.recipient] ?? 0; row.recipientPost = t.post?.[row.recipient] ?? null;
    row.vjsAccounts = vjs.accounts.length; row.ed25519 = t.ixs.some((ix) => ix.program === ED25519); row.edKeys = t.edKeys;
  }
  return row;
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const cfg = JSON.parse(readFileSync(flag('cfg'), 'utf8'));
  const source = rpcSource({ url: resolveRpcUrl({ rpcEnv: flag('rpc-env'), env: process.env }), cacheDir: flag('cache') ?? 'D:/Protocol-01-HQ/forensics-cache', minIntervalMs: cfg.minIntervalMs ?? 40, snapshot: cfg.snapshot });
  const from = Date.parse(cfg.from) / 1000; const to = Date.parse(cfg.to) / 1000;
  const programs = [cfg.keys.zk, cfg.keys.v2];
  const h = (await source.history(cfg.keys.zk, { cap: cfg.listCap ?? 20_000 })).filter((s) => s.time !== null && s.time >= from && s.time <= to);
  await source.prefetch(h.map((s) => s.sig));
  const rows = [];
  for (const s of h) { const t = await source.tx(s.sig); if (t) rows.push(indexTx(t, programs)); }
  // records of every VJS: the buffer's history holds its write_chunk transactions
  const vjs = rows.filter((r) => r.kind === 'vp_vjs' && r.ok);
  let found = 0;
  for (const r of vjs) {
    const bh = await source.history(r.buffer, { cap: 20_000 });
    await source.prefetch(bh.filter((x) => x.ok).map((x) => x.sig));
    // a buffer can serve many flows: this flow's records are the LAST final chunk written before its VJS
    let best = null;
    for (const b of bh) {
      if (!b.ok || b.slot > r.slot || (best && b.slot < best.slot)) continue;
      const t = await source.tx(b.sig);
      for (const ix of t?.ixs ?? []) if (ixName(ix) === 'write_chunk') { const rec = recordsFromChunk(ix.data); if (rec) best = { slot: b.slot, sig: b.sig, rec }; }
    }
    if (best) { r.records = best.rec.slice(0, 2); r.recordsHash = best.rec[2]; r.lastChunkSig = best.sig; found++; }
  }
  rows.sort((a, b) => a.slot - b.slot);
  writeFileSync(flag('out'), JSON.stringify({ from: cfg.from, to: cfg.to, programs, snapshot: cfg.snapshot, firstSlot: rows[0]?.slot ?? null, lastSlot: rows.at(-1)?.slot ?? null, rows }, null, 0));
  const kinds = rows.reduce((m, r) => ((m[`${r.kind}${r.ok ? '' : ':err'}`] = (m[`${r.kind}${r.ok ? '' : ':err'}`] ?? 0) + 1), m), {});
  console.log(`pass-3 index: ${rows.length} pool txs ${JSON.stringify(kinds)}; vjs ${vjs.length}, records found ${found}; history truncated ${!!h.truncated}; rpc ${JSON.stringify({ requests: source.stats().requests, cacheHits: source.stats().cacheHits })}`);
}

if (process.argv[1]?.endsWith('chainindex.mjs')) main().catch((e) => { console.error(`error: ${String(e.message).replace(/api-key=[^&\s"]+/g, 'api-key=<redacted>')}`); process.exit(2); });
