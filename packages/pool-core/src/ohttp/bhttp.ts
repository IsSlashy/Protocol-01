/**
 * Binary HTTP messages (RFC 9292), known-length form only: the inner request
 * and response an Oblivious HTTP gateway carries (RFC 9458 section 4). The
 * decoder accepts the truncated form (trailing empty sections left out).
 */
import { concat } from '../felt.js';

const te = new TextEncoder();
const td = new TextDecoder();

export function varint(n: number): Uint8Array {
  if (n < 0x40) return Uint8Array.of(n);
  if (n < 0x4000) return Uint8Array.of(0x40 | (n >> 8), n & 0xff);
  if (n < 0x40000000) return Uint8Array.of(0x80 | (n >>> 24), (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
  throw new Error('bhttp: length above 2^30');
}

class Reader {
  o = 0;
  constructor(readonly b: Uint8Array) {}
  get done() { return this.o >= this.b.length; }
  vint(): number {
    if (this.done) throw new Error('bhttp: truncated');
    const first = this.b[this.o];
    const len = 1 << (first >> 6);
    if (this.o + len > this.b.length) throw new Error('bhttp: truncated varint');
    let v = first & 0x3f;
    for (let i = 1; i < len; i++) v = v * 256 + this.b[this.o + i];
    this.o += len;
    return v;
  }
  bytes(): Uint8Array {
    const n = this.vint();
    if (this.o + n > this.b.length) throw new Error('bhttp: truncated field');
    const out = this.b.slice(this.o, this.o + n);
    this.o += n;
    return out;
  }
  str(): string { return td.decode(this.bytes()); }
  fields(): [string, string][] {
    if (this.done) return [];
    const sec = new Reader(this.bytes());
    const out: [string, string][] = [];
    while (!sec.done) out.push([sec.str(), sec.str()]);
    return out;
  }
  content(): Uint8Array { return this.done ? new Uint8Array(0) : this.bytes(); }
}

const lv = (b: Uint8Array) => concat(varint(b.length), b);
const fieldSection = (h: [string, string][]) => lv(concat(...h.flatMap(([k, v]) => [lv(te.encode(k.toLowerCase())), lv(te.encode(v))])));

export interface BRequest { method: string; scheme: string; authority: string; path: string; headers: [string, string][]; body: Uint8Array }
export interface BResponse { status: number; headers: [string, string][]; body: Uint8Array }

export function encodeRequest(r: BRequest): Uint8Array {
  return concat(varint(0), lv(te.encode(r.method)), lv(te.encode(r.scheme)), lv(te.encode(r.authority)), lv(te.encode(r.path)), fieldSection(r.headers), lv(r.body), varint(0));
}

export function decodeRequest(b: Uint8Array): BRequest {
  const r = new Reader(b);
  if (r.vint() !== 0) throw new Error('bhttp: not a known-length request');
  const method = r.str();
  const scheme = r.str();
  const authority = r.str();
  const path = r.str();
  return { method, scheme, authority, path, headers: r.fields(), body: r.content() };
}

export function encodeResponse(s: BResponse): Uint8Array {
  if (s.status < 200 || s.status > 599) throw new Error('bhttp: final status only');
  return concat(varint(1), varint(s.status), fieldSection(s.headers), lv(s.body), varint(0));
}

export function decodeResponse(b: Uint8Array): BResponse {
  const r = new Reader(b);
  if (r.vint() !== 1) throw new Error('bhttp: not a known-length response');
  let status = r.vint();
  // informational responses (1xx) carry their own field section before the final status
  while (status >= 100 && status < 200) { r.fields(); status = r.vint(); }
  return { status, headers: r.fields(), body: r.content() };
}
