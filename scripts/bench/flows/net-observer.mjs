// Rate-limit observer, preloaded into every timed live-flow process with
// `node --import=<this file>` (see net.mts observerImportOption).
//
// A port of tmp/bench-live/obs429.mjs, the observer that produced the 429 stall
// figures published on 2026-09-23, kept behaviour-identical so a new run
// compares with those figures. The only differences: the output directory comes
// from P01_NET_OBS_DIR (the old script read P01_OBS429_DIR), and this header.
//
// It wraps globalThis.fetch to RECORD, never alter, every request: start, end,
// HTTP status and whether the answer was a rate limit (HTTP 429, or an HTTP 200
// whose short JSON-RPC body carries code -32429 or 429, as Helius devnet sends).
// The response returned to the caller is the original object; the rate-limit
// check reads a clone in the background. Records go to
// $P01_NET_OBS_DIR/<pid>.jsonl, flushed every second and at exit, as
// {id,t0,t1,s,rl} or {id,t0,t1,err:1}. No URL, header or body is ever written:
// only times (epoch ms) and codes.
//
// The global guard keeps the old name __p01obs429 so two preloads (this file
// and the old script, or this file loaded twice) never wrap fetch twice.
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const dir = process.env.P01_NET_OBS_DIR;
if (dir && typeof globalThis.fetch === 'function' && !globalThis.__p01obs429) {
  globalThis.__p01obs429 = true;
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${process.pid}.jsonl`);
  const origin = performance.timeOrigin;
  const now = () => origin + performance.now();
  let buf = [];
  const flush = () => {
    if (!buf.length) return;
    try { appendFileSync(file, buf.join('\n') + '\n'); } catch { /* ignore */ }
    buf = [];
  };
  setInterval(flush, 1000).unref();
  process.on('exit', flush);
  const orig = globalThis.fetch;
  let seq = 0;
  globalThis.fetch = async function observedFetch(input, init) {
    const id = ++seq;
    const t0 = now();
    let res;
    try {
      res = await orig(input, init);
    } catch (e) {
      buf.push(JSON.stringify({ id, t0, t1: now(), err: 1 }));
      throw e;
    }
    const t1 = now();
    if (res.status === 429) {
      buf.push(JSON.stringify({ id, t0, t1, s: 429, rl: 1 }));
    } else {
      let clone = null;
      try { clone = res.clone(); } catch { /* body used */ }
      if (clone) {
        clone.text().then((t) => {
          const rl = t.length < 4000 && /"code"\s*:\s*-?32429|"code"\s*:\s*429\b/.test(t) ? 1 : 0;
          buf.push(JSON.stringify({ id, t0, t1, s: res.status, rl }));
        }, () => buf.push(JSON.stringify({ id, t0, t1, s: res.status, rl: 0 })));
      } else {
        buf.push(JSON.stringify({ id, t0, t1, s: res.status, rl: 0 }));
      }
    }
    return res;
  };
}
