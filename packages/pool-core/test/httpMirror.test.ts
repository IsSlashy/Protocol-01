/** WP10c (live flood 2026-10-06): a busy mirror answers 503 for a while; the wallet's window read tries again. */
import { describe, expect, it } from 'vitest';
import { httpMirror, type FetchLike } from '../src/transport/http.js';

describe('the mirror transport', () => {
  it('a 503 or a network error is tried again (up to 3 times); a 404 is not', async () => {
    let n = 0;
    const flaky: FetchLike = async () => {
      n++;
      if (n === 1) throw new Error('fetch failed');
      if (n === 2) return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) };
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, json: async () => ({}) };
    };
    const m = httpMirror('https://x.test', flaky, { retryMs: 1 });
    expect(Array.from(await m.window(3n))).toEqual([1, 2, 3]);
    expect(n).toBe(3);
    let k = 0;
    const missing: FetchLike = async () => { k++; return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) }; };
    await expect(httpMirror('https://x.test', missing, { retryMs: 1 }).window(3n)).rejects.toThrow(/404/);
    expect(k).toBe(1);
  });
});
