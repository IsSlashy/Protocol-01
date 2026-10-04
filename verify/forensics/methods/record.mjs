/**
 * Method 7, the held record: does anything the viewpoint received (note, record,
 * request or claim link, its own notes) carry or derive from a party's address,
 * transaction signature, deposit instruction data (16-byte aligned windows), or
 * exact slot? A match shared by hubMin or more parties is not identifying.
 */
import { b58decode } from '../model.mjs';

export const name = 'record';
export const kind = 'structural';

const hex = (b) => Buffer.from(b).toString('hex');

/** Every byte string and integer inside a JSON value. */
export function tokens(v, out = { bytes: new Set(), ints: new Set() }) {
  if (v === null || v === undefined) return out;
  if (Array.isArray(v)) {
    if (v.length >= 16 && v.every((x) => Number.isInteger(x) && x >= 0 && x < 256)) out.bytes.add(hex(v));
    else v.forEach((x) => tokens(x, out));
  } else if (typeof v === 'object') Object.values(v).forEach((x) => tokens(x, out));
  else if (typeof v === 'number' || typeof v === 'bigint') { if (Number.isInteger(Number(v))) out.ints.add(String(v)); }
  else if (typeof v === 'string') {
    for (const m of v.match(/[0-9a-fA-F]{32,}/g) ?? []) out.bytes.add(m.toLowerCase());
    for (const m of v.match(/[1-9A-HJ-NP-Za-km-z]{32,90}/g) ?? []) { const b = b58decode(m); if (b && b.length >= 16) out.bytes.add(hex(b)); }
    for (const m of v.match(/[A-Za-z0-9+/_-]{24,}={0,2}/g) ?? []) { const b = Buffer.from(m.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); if (b.length >= 16) out.bytes.add(hex(b)); }
    if (/^\d+$/.test(v)) out.ints.add(v);
  }
  return out;
}

export async function run(ctx) {
  const rec = { record: ctx.held.record ?? null, notes: ctx.held.notes ?? null, request: ctx.held.request ?? null, link: ctx.held.link ?? null };
  const tk = tokens(rec);
  const blob = [...tk.bytes].join('|');
  if (!tk.bytes.size && !tk.ints.size) return { hits: [], consistent: null, tried: 'no held record' };
  const marks = new Map();
  const mark = (addr, what) => { if (!marks.has(what)) marks.set(what, new Set()); marks.get(what).add(addr); };
  for (const p of ctx.parties.values()) {
    const ab = b58decode(p.addr);
    if (ab && blob.includes(hex(ab))) mark(p.addr, `address ${p.addr}`);
    for (const e of p.events) {
      const sb = b58decode(e.sig);
      if (sb && blob.includes(hex(sb))) mark(p.addr, `signature ${e.sig}`);
      if (e.data) for (let o = 8; o + 16 <= e.data.length; o += 8) { const w = hex(e.data.subarray(o, o + 16)); if (/^0+$/.test(w)) continue; if (blob.includes(w)) mark(p.addr, `deposit data bytes ${o}..${o + 16} of ${e.sig.slice(0, 12)}`); }
      if (e.slot !== undefined && tk.ints.has(String(e.slot))) mark(p.addr, `slot ${e.slot}`);
    }
  }
  const per = new Map();
  for (const [what, s] of marks) if (s.size < ctx.hubMin) for (const a of s) { if (!per.has(a)) per.set(a, []); per.get(a).push(`held record carries ${what}`); }
  return { hits: [...per].map(([addr, evidence]) => ({ addr, evidence })), consistent: null, tried: `${tk.bytes.size} byte strings and ${tk.ints.size} integers of the held record against ${ctx.parties.size} parties` };
}
