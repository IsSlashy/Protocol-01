/**
 * Founder 2026-10-07 point 86, the browser test: a fresh plug-and-play user opens /app, syncs, deposits (the send
 * deposits what the private balance lacks: one wallet signature) and sends to a fresh Styx address; every request the
 * pages and their workers make (HTTP and WebSocket) is captured, and the test FAILS if any of them goes to a
 * helius-rpc.com host, carries a JSON-RPC body to a host other than the page's origin, or opens a WebSocket to a host
 * other than the origin. A host that is not an RPC (the Vercel preview toolbar, for instance) is listed, not failed.
 *
 *   PLAYWRIGHT_CORE=<path to playwright-core> node scripts/bench/iproute/noThirdPartyRpc.cjs \
 *     --base <origin> --net <dir> --keys <dir> [--payer P] [--receiver R] [--amount 0.005] [--vercel-cwd <linked dir>]
 *
 * The payer's devnet key is <keys>/<payer>.json (fund it first: the send deposits 0.02 SOL for a 0.005 SOL payment
 * from an empty private balance); the receiver's key is made if missing. The page gets signatures only (signTransaction,
 * signAllTransactions, signMessage), never the key. Against a Vercel preview the protection bypass token is read with
 * the Vercel CLI from --vercel-cwd, used in the browser only, and never written. Exit 0 = no third-party RPC request.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');

const repo = createRequire(path.join(__dirname, '../../../package.json'));
const { Keypair } = repo('@solana/web3.js');
const nacl = repo('tweetnacl');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const BASE = String(arg('base', '')).replace(/\/$/, '');
const NET = arg('net');
const KEYS = arg('keys');
const PAYER = arg('payer', 'P');
const RECEIVER = arg('receiver', 'R');
const AMOUNT = arg('amount', '0.005');
if (!BASE || !NET || !KEYS) throw new Error('--base, --net and --keys are required');
const ORIGIN_HOST = new URL(BASE).host;
fs.mkdirSync(NET, { recursive: true });

let BYPASS = '';
if (!/^http:\/\/(localhost|127\.0\.0\.1)/.test(BASE) && arg('vercel-cwd')) {
  const vc = path.join(process.env.APPDATA || '', 'npm/node_modules/vercel/dist/vc.js');
  const out = execFileSync(process.execPath, [vc, 'project', 'protection', arg('vercel-project', 'protocol-01')], { cwd: arg('vercel-cwd'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const pj = JSON.parse(out.slice(out.indexOf('{')));
  BYPASS = Object.entries(pj.protectionBypass || {}).find(([, v]) => v.scope === 'automation-bypass')?.[0] || '';
}
const red = (u) => { let t = String(u).replace(/api-key=[^&\s"']+/gi, 'api-key=<redacted>'); if (BYPASS) t = t.split(BYPASS).join('<bypass>'); return t; };

const keyOf = (name) => {
  const f = path.join(KEYS, `${name}.json`);
  if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, 'utf8'))));
};

let phase = 'open';
const events = [];
function record(actor, e) {
  const row = { t: Date.now(), actor, phase, ...e };
  events.push(row);
  fs.appendFileSync(path.join(NET, `browser-${actor}.jsonl`), JSON.stringify(row) + '\n');
}
const rpcBody = (s) => { try { const j = JSON.parse(s); return (Array.isArray(j) ? j : [j]).some((x) => x && x.jsonrpc === '2.0' && typeof x.method === 'string'); } catch { return false; } };

async function person(name, profiles) {
  const kp = keyOf(name);
  const ctx = await chromium.launchPersistentContext(path.join(profiles, name), { channel: 'chrome', headless: true, viewport: { width: 1280, height: 900 } });
  await ctx.exposeBinding('__iprouteSign', (_s, bytes) => Array.from(nacl.sign.detached(Uint8Array.from(bytes), kp.secretKey)));
  await ctx.addInitScript(({ b58, bytes }) => {
    const handlers = {};
    const pk = { toBytes: () => Uint8Array.from(bytes), toBuffer: () => Uint8Array.from(bytes), toBase58: () => b58, toString: () => b58, toJSON: () => b58, equals: (o) => o && o.toBase58 && o.toBase58() === b58 };
    const sign = async (m) => Uint8Array.from(await window.__iprouteSign(Array.from(m)));
    async function signTx(tx) {
      if (typeof tx.serializeMessage === 'function') { tx.addSignature(tx.feePayer, await sign(tx.serializeMessage())); return tx; }
      tx.addSignature(tx.message.staticAccountKeys[0], await sign(tx.message.serialize()));
      return tx;
    }
    // a Phantom-like wallet that can only sign: a send through its own RPC is impossible by construction
    const w = {
      isPhantom: true, isConnected: false, publicKey: null,
      on(ev, cb) { (handlers[ev] ||= []).push(cb); }, off(ev, cb) { handlers[ev] = (handlers[ev] || []).filter((x) => x !== cb); },
      removeListener(ev, cb) { this.off(ev, cb); }, removeAllListeners() {},
      async connect() { this.isConnected = true; this.publicKey = pk; (handlers.connect || []).forEach((cb) => cb(pk)); return { publicKey: pk }; },
      async disconnect() { this.isConnected = false; this.publicKey = null; (handlers.disconnect || []).forEach((cb) => cb()); },
      signTransaction: signTx,
      async signAllTransactions(txs) { for (const t of txs) await signTx(t); return txs; },
      async signMessage(m) { return { signature: await sign(m), publicKey: pk }; },
      async signAndSendTransaction() { throw new Error('this test wallet never sends'); },
      async request() { throw new Error('not supported'); },
    };
    window.isPhantomInstalled = true;
    window.phantom = { solana: w };
    window.solana = w;
  }, { b58: kp.publicKey.toBase58(), bytes: Array.from(kp.publicKey.toBytes()) });
  ctx.on('request', (q) => {
    const buf = q.postDataBuffer();
    const text = buf && buf.length < 200_000 ? buf.toString('utf8') : '';
    record(name, { kind: 'http', method: q.method(), url: red(q.url()), rpc: rpcBody(text), bytes: buf ? buf.length : 0 });
  });
  const wire = (p) => p.on('websocket', (ws) => record(name, { kind: 'ws', url: red(ws.url()) }));
  ctx.on('page', wire);
  ctx.pages().forEach(wire);
  const page = ctx.pages()[0] || (await ctx.newPage());
  if (BYPASS) await page.goto(`${BASE}/robots.txt?x-vercel-protection-bypass=${BYPASS}&x-vercel-set-bypass-cookie=true`).catch(() => {});
  return { name, kp, ctx, page };
}

const text = (p) => p.evaluate(() => document.body.innerText);
async function until(p, re, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const t = await text(p);
    if (re.test(t)) return t;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await p.waitForTimeout(2_000);
  }
}

async function openApp(a) {
  await a.page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  await a.page.waitForTimeout(5_000);
  await a.page.locator('button.styx-lang-option[lang=en]').click();
  await a.page.getByRole('button', { name: /Phantom/ }).click();
  await a.page.getByRole('button', { name: /Sign to create your keys/ }).click({ timeout: 30_000 });
}

(async () => {
  const profiles = path.join(NET, 'profiles');
  const R = await person(RECEIVER, profiles);
  const P = await person(PAYER, profiles);
  const t0 = Date.now();
  await Promise.all([openApp(R), openApp(P)]);
  phase = 'sync';
  await until(P.page, /PRIVATE BALANCE\s+[\d.]+ SOL/, 15 * 60_000, 'the payer sync');
  await until(R.page, /PRIVATE BALANCE\s+[\d.]+ SOL/, 15 * 60_000, 'the receiver sync');
  await R.page.getByRole('button', { name: 'RECEIVE' }).click();
  await R.page.locator('[data-testid=v2-address-full] > summary').click();
  const address = (await R.page.locator('[data-testid=v2-address-full]').innerText()).split('\n').map((s) => s.trim()).find((s) => s.length > 200);
  if (!address) throw new Error('no Styx address on the receiver page');
  await P.page.locator('button.styx-app-tab').first().click();
  await P.page.fill('#p01-v2-amount', AMOUNT);
  await P.page.fill('#p01-v2-to', address);
  await P.page.waitForTimeout(4_000);
  // the short line and the folded one (textContent: a closed <details> hides its body from innerText)
  const routeLine = await P.page.locator('[data-testid=v2-route]').evaluate((e) => e.textContent ?? '').catch(() => '');
  phase = 'deposit';
  await P.page.getByRole('button', { name: 'Schedule the send' }).click();
  await until(P.page, /Scheduled: leaves|Leaving now|Landed at slot/, 5 * 60_000, 'the deposit');
  phase = 'send';
  const done = await until(P.page, /Landed at slot \d+/, 20 * 60_000, 'the landing');
  const slot = /Landed at slot (\d+)/.exec(done)[1];
  phase = 'after';
  await P.page.waitForTimeout(5_000);

  // the verdict: every request of every page and worker, per phase and host
  const bad = [];
  const table = new Map();
  for (const e of events) {
    let u;
    try { u = new URL(e.url); } catch { continue; }
    if (/^(data|blob|chrome-extension):$/.test(u.protocol)) continue;
    const own = u.host === ORIGIN_HOST;
    const key = `${e.phase}\t${own ? 'origin' : u.host}\t${e.kind}${e.rpc ? ' json-rpc' : ''}`;
    table.set(key, (table.get(key) || 0) + 1);
    if (/helius-rpc\.com$/i.test(u.hostname) || (!own && e.rpc) || (!own && e.kind === 'ws')) bad.push(`${e.actor} ${e.phase} ${e.kind} ${e.url}`);
  }
  const summary = { base: BASE.replace(BYPASS || '\u0000', '<bypass>'), payer: P.kp.publicKey.toBase58(), receiver: R.kp.publicKey.toBase58(), slot, seconds: Math.round((Date.now() - t0) / 1000), routeLine, requests: events.length, violations: bad.length, table: [...table].sort().map(([k, n]) => `${n}\t${k}`) };
  fs.writeFileSync(path.join(NET, 'verdict.json'), JSON.stringify({ ...summary, bad: bad.slice(0, 200) }, null, 1));
  console.log(summary.table.join('\n'));
  console.log(`payer ${summary.payer} landed at slot ${slot} after ${summary.seconds} s; ${events.length} requests; ${bad.length} to a third-party RPC`);
  for (const b of bad.slice(0, 20)) console.log(`VIOLATION ${b}`);
  await Promise.all([P.ctx.close(), R.ctx.close()]);
  process.exit(bad.length ? 1 : 0);
})().catch((e) => {
  console.error(`noThirdPartyRpc: ${String(e && e.stack || e).slice(0, 800)}`);
  process.exit(2);
});
