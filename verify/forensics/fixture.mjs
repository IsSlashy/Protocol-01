/** Synthetic local chains for the forensics tests (never touched any chain). */
import { createHash } from 'node:crypto';
import { anchorDisc, b58encode, SYSTEM } from './model.mjs';

export const POOL_PROGRAM = 'GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c';
export const addr = (name) => b58encode(createHash('sha256').update(`addr:${name}`).digest());
const sigOf = (n) => b58encode(createHash('sha512').update(`sig:${n}`).digest());

export function chain() {
  const records = [];
  let slot = 1000; let n = 0;
  const push = (payer, ixs, time, extra = {}) => {
    const keys = [...new Set([payer, ...ixs.flatMap((i) => [...i.a.map((x) => x[0]), i.p])])];
    const r = { sig: sigOf(++n), slot: ++slot, unix: time, ok: true, keys, payer, signers: [payer], ixs, fee: 5000, logs: [], ...extra };
    records.push(r);
    return r.sig;
  };
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
  return {
    records,
    transfer: (from, to, lamports, time) => push(from, [{ p: SYSTEM, a: [[from, true, true], [to, false, true]], d: Buffer.concat([Buffer.from([2, 0, 0, 0]), u64(lamports)]).toString('base64') }], time),
    deposit: (who, door, time, x = createHash('sha256').update(`x:${who}:${time}`).digest()) => push(who, [{ p: POOL_PROGRAM, a: [[who, true, true], [addr('pool'), false, true], [addr('queue'), false, true]], d: Buffer.concat([Buffer.from(anchorDisc('vp_deposit'), 'hex'), u64(door), x]).toString('base64') }], time),
    /** a relayed pool transaction: the relayer pays, creates a per-flow buffer, the pool pays `to` if given */
    poolTx: (relayer, time, to = null, buffer = addr(`buf:${time}`)) => push(relayer, [
      { p: SYSTEM, a: [[relayer, true, true], [buffer, true, true]], d: Buffer.concat([Buffer.from([0, 0, 0, 0]), u64(1_000_000), u64(64), Buffer.alloc(32)]).toString('base64') },
      { p: POOL_PROGRAM, a: [[relayer, true, true], [addr('pool'), false, true], [buffer, false, true], ...(to ? [[to, false, true]] : [])], d: Buffer.from(anchorDisc('vp_vjs'), 'hex').toString('base64') },
    ], time),
    /** a pool transaction paid by its own (non-infra) payer: a v1 spend by an ephemeral */
    spendBy: (payer, time, to) => push(payer, [{ p: POOL_PROGRAM, a: [[payer, true, true], [addr('pool'), false, true], [to, false, true]], d: Buffer.from('aa', 'hex').toString('base64') }], time),
  };
}

export const CFG = { programs: [POOL_PROGRAM], depositIx: ['vp_deposit'], infra: [addr('relayer')], maturityS: 300, windowS: 86_400, timingWindowS: 6 * 3600, hubMin: 3 };
