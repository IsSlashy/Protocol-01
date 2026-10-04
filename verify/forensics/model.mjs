/**
 * The normalized transaction every forensic method reads, built either from a
 * getTransaction answer (encoding json, maxSupportedTransactionVersion 0) or
 * from a local record (the litesvm shim's landed list). Plain Node, no deps.
 */
import { createHash } from 'node:crypto';

const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MAP = new Map([...ALPHA].map((c, i) => [c, i]));

export function b58decode(s) {
  let n = 0n;
  for (const c of s) {
    const v = MAP.get(c);
    if (v === undefined) return null;
    n = n * 58n + BigInt(v);
  }
  const out = [];
  while (n > 0n) { out.push(Number(n & 0xffn)); n >>= 8n; }
  for (const c of s) { if (c === '1') out.push(0); else break; }
  return Uint8Array.from(out.reverse());
}

export function b58encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = '';
  while (n > 0n) { s = ALPHA[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
  return s;
}

export const SYSTEM = '11111111111111111111111111111111';
export const ED25519 = 'Ed25519SigVerify111111111111111111111111111';

/** The public keys an Ed25519 precompile instruction carries in its data (a claim's payee key): public, never an account key. */
export function ed25519Keys(ix) {
  const d = ix.data; const out = [];
  if (ix.program !== ED25519 || d.length < 2) return out;
  for (let i = 0; i < d[0]; i++) {
    const o = 2 + 14 * i;
    if (o + 14 > d.length) break;
    const pkOff = d[o + 4] | (d[o + 5] << 8); const pkIx = d[o + 6] | (d[o + 7] << 8);
    if (pkIx === 0xffff && pkOff + 32 <= d.length) out.push(b58encode(d.subarray(pkOff, pkOff + 32)));
  }
  return out;
}
export const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';

/** Anchor discriminator: sha256("global:<name>")[0..8], hex. */
export const anchorDisc = (name) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8).toString('hex');

const u32 = (d, o) => d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] * 2 ** 24);
const u64 = (d, o) => Number(BigInt(u32(d, o)) | (BigInt(u32(d, o + 4)) << 32n));

/** System program and compute budget effects of one instruction. */
function effects(ix, out) {
  const d = ix.data;
  if (ix.program === SYSTEM && d.length >= 4) {
    const t = u32(d, 0);
    if (t === 2 && d.length >= 12) out.transfers.push({ from: ix.accounts[0], to: ix.accounts[1], lamports: u64(d, 4) });
    if (t === 0 && d.length >= 12) { out.transfers.push({ from: ix.accounts[0], to: ix.accounts[1], lamports: u64(d, 4) }); out.created.push({ funder: ix.accounts[0], account: ix.accounts[1] }); }
    if (t === 3 && d.length >= 12) { out.transfers.push({ from: ix.accounts[0], to: ix.accounts[1], lamports: u64(d, 4) }); out.created.push({ funder: ix.accounts[0], account: ix.accounts[1] }); }
  }
  if (ix.program === COMPUTE_BUDGET && d.length >= 1) {
    if (d[0] === 2 && d.length >= 5) out.cuLimit = u32(d, 1);
    if (d[0] === 3 && d.length >= 9) out.cuPrice = u64(d, 1);
  }
}

function finish(t) {
  t.programs = [...new Set(t.ixs.map((i) => i.program))];
  t.edKeys = t.ixs.flatMap(ed25519Keys);
  for (const ix of [...t.ixs, ...t.inner]) effects(ix, t);
  // close destinations: an account emptied in this transaction, paired with the account that gained the most
  if (t.deltas) {
    const gains = Object.entries(t.deltas).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    for (const [a, v] of Object.entries(t.deltas)) if (t.post?.[a] === 0 && v < 0 && gains.length) t.closes.push({ account: a, dest: gains[0][0] });
  }
  return t;
}

const blank = () => ({ transfers: [], created: [], closes: [], inner: [], cuLimit: null, cuPrice: null });

/** From getTransaction (encoding json). Returns null for a missing transaction. */
export function fromRpc(sig, r) {
  if (!r) return null;
  const msg = r.transaction.message;
  const loaded = r.meta?.loadedAddresses ?? { writable: [], readonly: [] };
  const keys = [...msg.accountKeys, ...loaded.writable, ...loaded.readonly];
  const nsig = msg.header.numRequiredSignatures;
  const mk = (ci) => ({ program: keys[ci.programIdIndex], accounts: ci.accounts.map((i) => keys[i]), data: b58decode(ci.data) ?? new Uint8Array() });
  const deltas = {}; const post = {};
  (r.meta?.preBalances ?? []).forEach((pre, i) => { const p = r.meta.postBalances[i]; if (p !== pre) deltas[keys[i]] = p - pre; post[keys[i]] = p; });
  const t = {
    ...blank(), sig, slot: r.slot, time: r.blockTime ?? null, ok: !r.meta?.err, version: r.version ?? 'legacy',
    feePayer: keys[0], signers: keys.slice(0, nsig), keys, alts: (msg.addressTableLookups ?? []).map((l) => l.accountKey),
    blockhash: msg.recentBlockhash, fee: r.meta?.fee ?? null, cu: r.meta?.computeUnitsConsumed ?? null,
    ixs: msg.instructions.map(mk), deltas, post, logCount: (r.meta?.logMessages ?? []).length,
    writable: Object.keys(deltas),
  };
  t.inner = (r.meta?.innerInstructions ?? []).flatMap((g) => g.instructions.map(mk));
  return finish(t);
}

/** From a local record: { sig, slot, unix, ok, keys, payer, signers, ixs: [{ p, a: [[key, signer, writable]], d (base64) }], fee, cu, alts, version }. */
export function fromLocal(l) {
  const t = {
    ...blank(), sig: l.sig, slot: l.slot, time: l.unix, ok: l.ok, version: l.version ?? 'legacy', feePayer: l.payer ?? l.keys[0],
    signers: l.signers ?? [l.payer ?? l.keys[0]], keys: l.keys, alts: l.alts ?? [], blockhash: l.blockhash ?? null, fee: l.fee ?? null, cu: l.cu ?? null,
    ixs: (l.ixs ?? []).map((ix) => ({ program: ix.p, accounts: ix.a.map((x) => x[0]), data: Uint8Array.from(Buffer.from(ix.d, 'base64')) })),
    deltas: null, post: null, logCount: (l.logs ?? []).length,
    writable: [...new Set((l.ixs ?? []).flatMap((ix) => ix.a.filter((x) => x[2]).map((x) => x[0])))],
  };
  // balances the local run recorded (shim with P01_FORENSICS_OUT): same deltas and post as getTransaction gives
  if (l.bal) {
    t.deltas = {}; t.post = {};
    l.bal.keys.forEach((k, i) => { t.post[k] = l.bal.post[i]; if (l.bal.post[i] !== l.bal.pre[i]) t.deltas[k] = l.bal.post[i] - l.bal.pre[i]; });
  }
  return finish(t);
}

/** Every address a transaction names, its instruction accounts included. */
export const namesOf = (t) => new Set([...t.keys, ...t.ixs.flatMap((i) => i.accounts), ...t.inner.flatMap((i) => i.accounts), ...(t.edKeys ?? [])]);
