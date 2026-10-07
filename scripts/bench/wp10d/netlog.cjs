/**
 * WP10d point 56: log every outgoing request of one of our server processes (the local worker in the Railway role,
 * next dev in the Vercel role) as JSON lines to $P01_NETLOG, tagged $P01_NETLOG_TAG. Loaded with
 * NODE_OPTIONS="--require <this file>". Covers node:http and node:https (node-fetch, the web3.js HTTP client),
 * globalThis.fetch (undici) and the ws frames web3.js sends (rpc-websockets). Any api-key in a URL is redacted;
 * binary bodies are kept as length, sha256 and hex (they are submissions: public statement data and sealed records).
 */
'use strict';
const http = require('node:http');
const https = require('node:https');
const { appendFileSync } = require('node:fs');
const { createHash } = require('node:crypto');

const OUT = process.env.P01_NETLOG;
const TAG = process.env.P01_NETLOG_TAG || 'server';
const red = (u) => String(u).replace(/api-key=[^&\s"']+/gi, 'api-key=<redacted>');
function bodyOf(buf) {
  if (!buf || buf.length === 0) return { body: '' };
  const s = buf.toString('utf8');
  // JSON-RPC and other text bodies stay text; anything else is kept as hex with its hash
  if (/^[\x09\x0a\x0d\x20-\x7e]*$/.test(s.slice(0, 2000))) return { body: red(s).slice(0, 50_000) };
  return { bodyLen: buf.length, bodySha256: createHash('sha256').update(buf).digest('hex'), bodyHex: buf.toString('hex').slice(0, 400_000) };
}
function log(e) {
  if (!OUT) return;
  try { appendFileSync(OUT, JSON.stringify({ t: Date.now(), tag: TAG, pid: process.pid, ...e }) + '\n'); } catch { /* never break the server */ }
}

for (const [mod, proto] of [[https, 'https:'], [http, 'http:']]) {
  const orig = mod.request;
  mod.request = function patched(...args) {
    const req = orig.apply(this, args);
    let url = '?';
    try {
      const a = args[0];
      if (typeof a === 'string' || a instanceof URL) url = String(a);
      else url = `${a.protocol || proto}//${a.hostname || a.host}${a.port ? `:${a.port}` : ''}${a.path || ''}`;
    } catch { /* keep '?' */ }
    const chunks = [];
    const w = req.write; const e = req.end;
    req.write = function (c, ...r) { if (c && typeof c !== 'function') chunks.push(Buffer.from(c)); return w.call(this, c, ...r); };
    req.end = function (c, ...r) {
      if (c && typeof c !== 'function') chunks.push(Buffer.from(c));
      log({ kind: 'http', method: req.method, url: red(url), ...bodyOf(Buffer.concat(chunks)) });
      return e.call(this, c, ...r);
    };
    return req;
  };
}

if (typeof globalThis.fetch === 'function') {
  const of = globalThis.fetch;
  globalThis.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? String(input) : input.url;
    let b = init && init.body;
    let buf = null;
    if (typeof b === 'string') buf = Buffer.from(b);
    else if (b instanceof Uint8Array || b instanceof ArrayBuffer) buf = Buffer.from(b);
    log({ kind: 'fetch', method: (init && init.method) || 'GET', url: red(url), ...bodyOf(buf) });
    return of.call(this, input, init);
  };
}

try {
  const rpcWs = require.resolve('rpc-websockets', { paths: [require.resolve('@solana/web3.js', { paths: [process.cwd()] })] });
  const WS = require(require.resolve('ws', { paths: [rpcWs] }));
  const send = WS.prototype.send;
  WS.prototype.send = function (data, ...r) {
    log({ kind: 'ws', url: red(this.url), ...bodyOf(Buffer.isBuffer(data) ? data : Buffer.from(String(data))) });
    return send.call(this, data, ...r);
  };
} catch (e) {
  log({ kind: 'note', note: `ws not patched: ${String(e && e.message).slice(0, 200)}` });
}
log({ kind: 'note', note: 'netlog loaded' });
