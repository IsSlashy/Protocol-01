/**
 * Launch (founder 2026-10-07 points 73 and 74): the WP10d driver against the Vercel PREVIEW: a fresh profile and a fresh
 * devnet key per actor, the preview's protection passed by its bypass cookie (the token never written: redacted), and
 * every finished request's sizes and edge-cache header written to <net>/resp-<actor>.jsonl (bytes and sync time).
 *   node scripts/bench/launch/driver.cjs <netDir> <port> <base>
 *
 * Below, the WP10d text. WP10d items 3 and 5: drive the real web app (next dev, the Vercel role) in system Chrome through Playwright, one
 * persistent profile per actor (a person, so a distinct IP in real life), each with its own devnet key behind an
 * injected Phantom-like wallet (the key stays in this Node process; the page only gets signatures). Every request a
 * page makes (HTTP and WebSocket frames) is captured to <net>/browser-<actor>.jsonl with its time; any api-key in a
 * URL is redacted; no secret is written. A control port takes small async JS snippets (driven from the shell).
 *
 *   node scripts/bench/wp10d/driver.cjs <netDir> <port>
 *   curl -s 127.0.0.1:<port>/eval --data-binary 'return await page("P").title()'
 */
'use strict';
const { chromium } = require('C:/Users/Slashy/AppData/Local/npm-cache/_npx/9833c18b2d85bc59/node_modules/playwright-core');
const { Keypair } = require('@solana/web3.js');
const nacl = require('tweetnacl');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const NET = process.argv[2];
const PORT = Number(process.argv[3] || 9333);
const BASE = (process.argv[4] || '').replace(/\/$/, '');
const KEYS = 'D:/Protocol-01-HQ/keys/launch-2026-10-07';
const PROFILES = 'D:/Protocol-01-HQ/launch-browser/profiles';
const { execFileSync } = require('node:child_process');
const prot = execFileSync(process.execPath, ['C:/Users/Slashy/AppData/Roaming/npm/node_modules/vercel/dist/vc.js', 'project', 'protection', 'protocol-01'], { cwd: 'D:/Protocol-01-v2', encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const pj = JSON.parse(prot.slice(prot.indexOf('{')));
const BYPASS = Object.entries(pj.protectionBypass || {}).find(([, v]) => v.scope === 'automation-bypass')?.[0] || '';
fs.mkdirSync(NET, { recursive: true });
fs.mkdirSync(KEYS, { recursive: true });
fs.mkdirSync(PROFILES, { recursive: true });

const red = (u) => { let t = String(u).replace(/api-key=[^&\s"']+/gi, 'api-key=<redacted>'); if (BYPASS) t = t.split(BYPASS).join('<bypass>'); return t; };
const actors = new Map();

function keyOf(name) {
  const f = path.join(KEYS, `${name}.json`);
  if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, 'utf8'))));
}

function bodyOf(req) {
  const buf = req.postDataBuffer();
  if (!buf || buf.length === 0) return {};
  const s = buf.toString('utf8');
  if (/^[\x09\x0a\x0d\x20-\x7e]*$/.test(s.slice(0, 2000))) return { body: red(s).slice(0, 50_000) };
  return { bodyLen: buf.length, bodySha256: createHash('sha256').update(buf).digest('hex'), bodyHex: buf.toString('hex').slice(0, 400_000) };
}

async function open(name, o = {}) {
  if (actors.has(name)) return actors.get(name);
  const kp = keyOf(name);
  const out = path.join(NET, `browser-${name}.jsonl`);
  const log = (e) => fs.appendFileSync(out, JSON.stringify({ t: Date.now(), actor: name, ...e }) + '\n');
  const ctx = await chromium.launchPersistentContext(path.join(PROFILES, name), {
    channel: 'chrome', headless: o.headless !== false, acceptDownloads: true, viewport: { width: 1280, height: 900 },
    downloadsPath: path.join(PROFILES, `${name}-downloads`),
  });
  await ctx.exposeBinding('__wp10dSign', (_src, bytes) => Array.from(nacl.sign.detached(Uint8Array.from(bytes), kp.secretKey)));
  await ctx.addInitScript(({ b58, bytes }) => {
    const handlers = {};
    const pk = { toBytes: () => Uint8Array.from(bytes), toBuffer: () => Uint8Array.from(bytes), toBase58: () => b58, toString: () => b58, toJSON: () => b58, equals: (o) => o && o.toBase58 && o.toBase58() === b58 };
    const sign = async (msg) => Uint8Array.from(await window.__wp10dSign(Array.from(msg)));
    async function signTx(tx) {
      if (typeof tx.serializeMessage === 'function') { tx.addSignature(tx.feePayer, await sign(tx.serializeMessage())); return tx; }
      tx.addSignature(tx.message.staticAccountKeys[0], await sign(tx.message.serialize()));
      return tx;
    }
    const wallet = {
      isPhantom: true, isConnected: false, publicKey: null,
      on(ev, cb) { (handlers[ev] ||= []).push(cb); }, off(ev, cb) { handlers[ev] = (handlers[ev] || []).filter((x) => x !== cb); },
      removeListener(ev, cb) { this.off(ev, cb); }, removeAllListeners() {},
      async connect() { this.isConnected = true; this.publicKey = pk; (handlers.connect || []).forEach((cb) => cb(pk)); return { publicKey: pk }; },
      async disconnect() { this.isConnected = false; this.publicKey = null; (handlers.disconnect || []).forEach((cb) => cb()); },
      signTransaction: signTx,
      async signAllTransactions(txs) { for (const t of txs) await signTx(t); return txs; },
      async signMessage(m) { return { signature: await sign(m), publicKey: pk }; },
      async request() { throw new Error('not supported'); },
    };
    window.isPhantomInstalled = true;
    window.phantom = { solana: wallet };
    window.solana = wallet;
  }, { b58: kp.publicKey.toBase58(), bytes: Array.from(kp.publicKey.toBytes()) });
  ctx.on('request', (req) => { try { log({ kind: 'http', method: req.method(), url: red(req.url()), type: req.resourceType(), ...bodyOf(req) }); } catch { /* keep going */ } });
  ctx.on('page', (p) => wire(p));
  const rout = path.join(NET, `resp-${name}.jsonl`);
  ctx.on('requestfinished', async (req) => {
    try {
      const sz = await req.sizes();
      const res = await req.response();
      const tm = req.timing();
      fs.appendFileSync(rout, JSON.stringify({ t: Date.now(), url: red(req.url()), method: req.method(), status: res ? res.status() : 0, body: sz.responseBodySize, hdr: sz.responseHeadersSize, reqBody: sz.requestBodySize, cache: res ? (res.headers()['x-vercel-cache'] || '') : '', ms: Math.round(tm.responseEnd) }) + String.fromCharCode(10));
    } catch { /* keep going */ }
  });
  if (BASE && BYPASS && o.bypass !== false) {
    const p0 = ctx.pages()[0] || (await ctx.newPage());
    await p0.goto(`${BASE}/robots.txt?x-vercel-protection-bypass=${BYPASS}&x-vercel-set-bypass-cookie=true`).catch(() => {});
  }
  const wire = (p) => p.on('websocket', (ws) => {
    log({ kind: 'ws-open', url: red(ws.url()) });
    ws.on('framesent', (f) => log({ kind: 'ws-sent', url: red(ws.url()), body: red(typeof f.payload === 'string' ? f.payload : `<${f.payload.length} bytes>`).slice(0, 20_000) }));
  });
  ctx.pages().forEach(wire);
  const page = ctx.pages()[0] || (await ctx.newPage());
  const a = { name, kp, ctx, page, log, address: kp.publicKey.toBase58() };
  actors.set(name, a);
  return a;
}

/** the visible buttons, inputs and texts of a page, short (to drive the UI from the shell) */
async function dump(name, max = 3000) {
  const p = actors.get(name).page;
  return (await p.evaluate(() => {
    const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const out = [];
    for (const e of document.querySelectorAll('button, input, textarea, select, [role=alertdialog], [data-testid], label')) {
      if (!vis(e)) continue;
      const t = (e.innerText || e.value || e.getAttribute('aria-label') || e.placeholder || '').trim().replace(/\s+/g, ' ').slice(0, 140);
      out.push(`${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}${e.dataset.testid ? '[' + e.dataset.testid + ']' : ''}${e.disabled ? '(disabled)' : ''}: ${t}`);
    }
    return out.join('\n');
  })).slice(0, max);
}

const ctxApi = { open, dump, page: (n) => actors.get(n).page, actor: (n) => actors.get(n), actors, fs, path, NET, BASE };

http.createServer(async (req, res) => {
  let code = '';
  req.on('data', (c) => (code += c));
  req.on('end', async () => {
    try {
      const fn = new Function('api', `return (async () => { const { open, dump, page, actor, BASE } = api; ${code} })()`);
      const r = await fn(ctxApi);
      res.end(typeof r === 'string' ? r : JSON.stringify(r ?? null, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    } catch (e) {
      res.statusCode = 500;
      res.end(`ERR ${String(e && e.stack || e).slice(0, 1500)}`);
    }
  });
}).listen(PORT, '127.0.0.1', () => console.log(`launch driver on ${PORT}`));
