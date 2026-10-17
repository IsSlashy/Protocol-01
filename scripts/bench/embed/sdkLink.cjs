/**
 * sdkv2-2026-10-17, the headless end-to-end check of the SDK v2 on Solana devnet, against a local v2 build listing the
 * demo partner (examples/styx-sdk-demo) as its test integrator:
 *
 *  1. the sender, on the partner's page, clicks the Styx button; the frame has no balance for this site, so it opens
 *     styx.cash/app#pair=...; there the sender's test wallet opens its own balance and allows it; the frame gets its
 *     balance (never the words on the partner's page);
 *  2. the frame's balance does not cover the link: "Add funds" opens styx.cash/app#request=...; /app pays that request
 *     from the sender's own balance (it deposits the door it lacks, in /app, never in the frame);
 *  3. once that payment is ready in the frame, the sender confirms: a claim link of AMOUNT SOL, shown in the frame only;
 *  4. a receiver opens the link on styx.cash/r (the claim page shows the amount), then on the partner's /r: the frame
 *     pairs the receiver's own balance the same way and claims into the receiver's balance on that site.
 *
 * FAILS unless: the sender's partner page got exactly [ready, sent] and the receiver's [ready, claimed], each of four
 * fields at most, from the Styx origin; no message, URL or request body of any page carries the link's secret or text;
 * no request of the Styx pages goes to a third-party RPC or an analytics beacon.
 *
 *   PLAYWRIGHT_CORE=<path> node scripts/bench/embed/sdkLink.cjs --base <styx origin> --demo <partner origin> \
 *     --net <dir> --sender <devnet key file> --receiver <devnet key file> [--amount 0.0025]
 *
 * The pages get signatures only, never a key; key files are read here and nothing of them is printed but public keys.
 * A status line goes to <net>/status.txt at every step, for a watcher.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const repo = createRequire(path.join(__dirname, '../../../package.json'));
const { Keypair } = repo('@solana/web3.js');
const nacl = repo('tweetnacl');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const BASE = String(arg('base', '')).replace(/\/$/, '');
const DEMO = String(arg('demo', '')).replace(/\/$/, '');
const NET = arg('net');
const AMOUNT = arg('amount', '0.0025');
const SENDER = arg('sender');
const RECEIVER = arg('receiver');
if (!BASE || !DEMO || !NET || !SENDER || !RECEIVER) throw new Error('--base, --demo, --net, --sender and --receiver are required');
const BASE_HOST = new URL(BASE).host;
const DEMO_HOST = new URL(DEMO).host;
fs.mkdirSync(NET, { recursive: true });

const keyOf = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, 'utf8'))));
let phase = 'start';
const events = [];
const log = (s) => {
  const line = `${new Date().toISOString()} ${s}`;
  console.log(line);
  fs.appendFileSync(path.join(NET, 'run.log'), line + '\n');
};
const status = (s) => {
  phase = s;
  fs.writeFileSync(path.join(NET, 'status.txt'), `${new Date().toISOString()} ${s}\n`);
  log(`phase ${s}`);
};
const rpcBody = (s) => { try { const j = JSON.parse(s); return (Array.isArray(j) ? j : [j]).some((x) => x && x.jsonrpc === '2.0' && typeof x.method === 'string'); } catch { return false; } };

async function person(name, keyFile) {
  const kp = keyOf(keyFile);
  const ctx = await chromium.launchPersistentContext(path.join(NET, 'profiles', name), { headless: true, locale: 'en-US', viewport: { width: 1280, height: 900 } });
  await ctx.exposeBinding('__embedSign', (_s, bytes) => Array.from(nacl.sign.detached(Uint8Array.from(bytes), kp.secretKey)));
  await ctx.addInitScript(({ b58, bytes }) => {
    // a Phantom-like wallet that can only sign; it injects into top-level pages only, as Phantom does
    if (window.top !== window) return;
    const handlers = {};
    const pk = { toBytes: () => Uint8Array.from(bytes), toBuffer: () => Uint8Array.from(bytes), toBase58: () => b58, toString: () => b58, toJSON: () => b58, equals: (o) => o && o.toBase58 && o.toBase58() === b58 };
    const sign = async (m) => Uint8Array.from(await window.__embedSign(Array.from(m)));
    async function signTx(tx) {
      if (typeof tx.serializeMessage === 'function') { tx.addSignature(tx.feePayer, await sign(tx.serializeMessage())); return tx; }
      tx.addSignature(tx.message.staticAccountKeys[0], await sign(tx.message.serialize()));
      return tx;
    }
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
    events.push({ actor: name, phase, url: q.url(), frame: q.frame() && q.frame().parentFrame() ? 'sub' : 'top', body: buf ? buf.toString('latin1') : '', rpc: buf && buf.length < 200_000 ? rpcBody(buf.toString('utf8')) : false });
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  return { name, kp, ctx, page };
}

const text = (p) => p.evaluate(() => document.body.innerText);
async function until(p, re, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const t = await text(p).catch(() => '');
    if (re.test(t)) return t;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await p.waitForTimeout(2_000);
  }
}
/** /app in a tab: English, the test wallet, the private balance's own signature, then wait for the balance line */
async function openApp(tab, who) {
  await tab.waitForLoadState('domcontentloaded');
  await tab.waitForTimeout(4_000);
  await tab.locator('button.styx-lang-option[lang=en]').click({ timeout: 30_000 }).catch(() => {});
  // a second /app tab of the same browser may reconnect the wallet by itself: click what is there, in order
  const phantom = tab.getByRole('button', { name: /Phantom/ }).first();
  const sign = tab.getByRole('button', { name: /Sign to create your keys/ });
  const end = Date.now() + 2 * 60_000;
  for (let signed = false; !signed; ) {
    if (await sign.isVisible().catch(() => false)) {
      await sign.click();
      signed = true;
    } else if (await phantom.isVisible().catch(() => false)) await phantom.click().catch(() => {});
    else if (Date.now() > end) throw new Error(`timeout: ${who}: no wallet step on /app`);
    await tab.waitForTimeout(1_500);
  }
  await until(tab, /PRIVATE BALANCE\s+[\d.]+ SOL/, 15 * 60_000, `${who}: /app balance`);
}
/** the frame's text, from its own document */
const frameOf = (p) => p.frameLocator('iframe[src*="/embed/"]');
async function frameUntil(p, testid, ms, what) {
  const loc = frameOf(p).locator(`[data-testid=${testid}]`);
  await loc.first().waitFor({ timeout: ms }).catch(() => { throw new Error(`timeout: ${what}`); });
  return loc.first();
}
async function pair(p, who) {
  const popup = p.waitForEvent('popup', { timeout: 60_000 });
  await (await frameUntil(p, 'embed-pair-start', 10 * 60_000, `${who}: the pairing button`)).click();
  const tab = await popup;
  await openApp(tab, who);
  const allow = tab.locator('[data-testid=v2-pair-allow]');
  await allow.waitFor({ timeout: 5 * 60_000 });
  const end = Date.now() + 10 * 60_000;
  while (!(await allow.isEnabled())) {
    if (Date.now() > end) throw new Error(`timeout: ${who}: Allow never enabled`);
    await tab.waitForTimeout(2_000);
  }
  await allow.click();
  await tab.locator('[data-testid=v2-pair-done]').waitFor({ timeout: 2 * 60_000 });
  log(`${who}: paired`);
  await tab.close();
  await p.bringToFront();
}

(async () => {
  const t0 = Date.now();
  const S = await person('S', SENDER);
  const R = await person('R', RECEIVER);
  log(`sender ${S.kp.publicKey.toBase58()} receiver ${R.kp.publicKey.toBase58()} amount ${AMOUNT}`);

  // 1. the sender on the partner page; pairing
  status('sender-partner');
  await S.page.goto(`${DEMO}/?amount=${encodeURIComponent(AMOUNT)}`, { waitUntil: 'load' });
  await S.page.locator('#styx-pay').locator('button').click();
  await pair(S.page, 'sender');

  // 2. funding from /app
  status('sender-fund');
  const fundTab = S.ctx.waitForEvent('page', { timeout: 15 * 60_000 });
  await (await frameUntil(S.page, 'embed-fund-start', 20 * 60_000, 'sender: the funding button')).click();
  const app = await fundTab;
  await openApp(app, 'sender /app');
  // a fresh balance in /app: the send deposits the door it lacks (in /app, one wallet signature) and leaves by itself
  const schedule = app.getByRole('button', { name: 'Schedule the send' });
  const end = Date.now() + 15 * 60_000;
  while (!((await schedule.isVisible().catch(() => false)) && (await schedule.isEnabled().catch(() => false)))) {
    if (Date.now() > end) throw new Error('timeout: /app never offered to pay the request');
    await app.waitForTimeout(3_000);
  }
  await schedule.click();
  log('sender /app: scheduled (the door it lacks deposited in /app)');
  await until(app, /Landed at slot \d+/, 40 * 60_000, 'sender /app: the request paid');
  log('sender /app: the request is paid');
  await S.page.bringToFront();

  // 3. the link, once the frame's balance is ready
  status('sender-link');
  const confirm = await frameUntil(S.page, 'embed-confirm', 5 * 60_000, 'sender: the confirm button');
  const ready = Date.now() + 30 * 60_000;
  for (let i = 0; !(await confirm.isEnabled()); i++) {
    if (Date.now() > ready) throw new Error('timeout: the confirm never enabled');
    if (i % 20 === 0) {
      const card = await frameOf(S.page).locator('[data-testid=embed-link]').innerText().catch(() => '');
      log(`sender: waiting for the confirm: ${card.replace(/\s+/g, ' ').replace(/[A-Za-z0-9_-]{40,}/g, '<long>').slice(0, 240)}`);
    }
    await S.page.bringToFront();
    await frameOf(S.page).locator('[data-testid=embed-link]').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await S.page.waitForTimeout(3_000);
  }
  const tConfirm = Date.now();
  await S.page.waitForTimeout(1_500);
  await confirm.click();
  const urlEl = await frameUntil(S.page, 'embed-link-url', 10 * 60_000, 'sender: the link');
  let link = '';
  for (let i = 0; i < 60 && !/\/r#[A-Za-z0-9_-]{43}$/.test(link); i++) {
    link = (await urlEl.innerText()).trim();
    await S.page.waitForTimeout(2_000);
  }
  if (!/\/r#[A-Za-z0-9_-]{43}$/.test(link)) throw new Error('no short link in the frame');
  const secret = link.slice(link.indexOf('#') + 1);
  log(`sender: link ready ${Math.round((Date.now() - tConfirm) / 1000)} s after the confirm, on ${new URL(link).origin} (secret not printed)`);
  await frameOf(S.page).locator('[data-testid=embed-close]').click();
  await S.page.waitForTimeout(2_000);
  const senderStatus = await S.page.locator('#status').innerText();
  const senderMessages = await S.page.evaluate(() => window.__styxMessages);

  // 4a. the receiver opens it on styx.cash/r: the claim page with the amount
  status('receiver-styx');
  await R.page.goto(`${BASE}/r#${secret}`, { waitUntil: 'domcontentloaded' });
  await until(R.page, new RegExp(`${AMOUNT.replace('.', '\\.')} SOL`), 3 * 60_000, 'receiver: the amount on styx.cash/r');
  log('receiver: styx.cash/r shows the amount');

  // 4b. then on the partner's /r: pairing, claim into the receiver's balance on that site
  status('receiver-partner');
  await R.page.goto(`${DEMO}/r#${secret}`, { waitUntil: 'load' });
  const partnerUrl = R.page.url();
  await pair(R.page, 'receiver');
  status('receiver-claim');
  const claimBtn = await frameUntil(R.page, 'embed-claim-button', 30 * 60_000, 'receiver: the claim button');
  const cEnd = Date.now() + 15 * 60_000;
  while (!(await claimBtn.isEnabled())) {
    if (Date.now() > cEnd) throw new Error('timeout: claim never enabled');
    await R.page.waitForTimeout(3_000);
  }
  let claimed = false;
  for (let attempt = 1; attempt <= 6 && !claimed; attempt++) {
    await claimBtn.click();
    const done = await Promise.race([
      frameOf(R.page).locator('[data-testid=embed-claimed]').waitFor({ timeout: 6 * 60_000 }).then(() => true),
      frameOf(R.page).getByText(/did not go through/).waitFor({ timeout: 6 * 60_000 }).then(() => false),
    ]).catch(() => false);
    if (done) claimed = true;
    else {
      log(`receiver: claim attempt ${attempt} not landed (the link note may still be maturing); the frame again`);
      await R.page.goto(`${DEMO}/r#${secret}`, { waitUntil: 'load' });
      await (await frameUntil(R.page, 'embed-claim-button', 30 * 60_000, 'receiver: the claim button again')).waitFor();
      await R.page.waitForTimeout(60_000);
    }
  }
  if (!claimed) throw new Error('the claim never landed');
  await R.page.waitForTimeout(2_000);
  const receiverStatus = await R.page.locator('#status').innerText();
  const receiverMessages = await R.page.evaluate(() => window.__styxMessages);
  status('verdict');

  // the verdict
  const problems = [];
  const expectStatuses = (who, msgs, want) => {
    const got = msgs.map((m) => (m.data && m.data.type === 'styx:status' ? m.data.status : m.data && m.data.type));
    if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${who}: the partner page got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    for (const m of msgs) {
      if (m.origin !== BASE) problems.push(`${who}: a message from ${m.origin}`);
      const keys = Object.keys(m.data || {}).sort().join(',');
      if (!['type,v', 'id,status,type,v'].includes(keys)) problems.push(`${who}: a message with ${keys}`);
    }
  };
  expectStatuses('sender', senderMessages, ['styx:ready', 'sent', 'closed']);
  expectStatuses('receiver', receiverMessages, ['styx:ready', 'claimed']);
  if (senderStatus.trim() !== '{"status":"sent"}') problems.push(`sender page status ${senderStatus}`);
  if (receiverStatus.trim() !== '{"status":"claimed"}') problems.push(`receiver page status ${receiverStatus}`);
  if (partnerUrl.includes(secret)) problems.push('the partner /r kept the secret in its URL');
  const all = JSON.stringify([senderMessages, receiverMessages]);
  for (const s of [secret, 'styx-claim', S.kp.publicKey.toBase58(), R.kp.publicKey.toBase58()]) if (all.includes(s)) problems.push(`a partner message carries ${s === secret ? 'the secret' : s.slice(0, 12)}`);
  for (const e of events) {
    if (e.url.includes(secret) || e.body.includes(secret)) problems.push(`the secret in a request: ${e.actor} ${e.phase} ${new URL(e.url).host}${new URL(e.url).pathname}`);
    let u;
    try { u = new URL(e.url); } catch { continue; }
    if (/^(data|blob|chrome-extension):$/.test(u.protocol)) continue;
    if (/helius-rpc\.com$/i.test(u.hostname) || (e.rpc && u.host !== BASE_HOST)) problems.push(`third-party RPC ${e.actor} ${e.phase} ${u.host}`);
    if (/\/_vercel\//.test(u.pathname) || /vercel-insights|va\.vercel/.test(u.hostname)) problems.push(`analytics ${e.actor} ${e.phase} ${u.host}${u.pathname}`);
    if (u.host !== BASE_HOST && u.host !== DEMO_HOST) problems.push(`another host ${e.actor} ${e.phase} ${u.host}`);
  }
  const partnerRequests = events.filter((e) => { try { return new URL(e.url).host === DEMO_HOST; } catch { return false; } }).map((e) => new URL(e.url).pathname);
  const summary = {
    base: BASE, demo: DEMO, amount: AMOUNT, sender: S.kp.publicKey.toBase58(), receiver: R.kp.publicKey.toBase58(),
    linkOrigin: new URL(link).origin, linkLength: link.length,
    seconds: { total: Math.round((Date.now() - t0) / 1000) },
    senderMessages: senderMessages.map((m) => ({ origin: m.origin, type: m.data && m.data.type, status: m.data && m.data.status, keys: Object.keys(m.data || {}).sort() })),
    receiverMessages: receiverMessages.map((m) => ({ origin: m.origin, type: m.data && m.data.type, status: m.data && m.data.status, keys: Object.keys(m.data || {}).sort() })),
    partnerRequests: [...new Set(partnerRequests)], requests: events.length, problems: [...new Set(problems)],
  };
  fs.writeFileSync(path.join(NET, 'verdict.json'), JSON.stringify(summary, null, 1));
  log(`sender ${senderStatus}, receiver ${receiverStatus}; ${events.length} requests; ${summary.problems.length} problems`);
  for (const p of summary.problems) log(`PROBLEM ${p}`);
  status(summary.problems.length ? 'FAILED' : 'PASSED');
  await Promise.all([S.ctx.close(), R.ctx.close()]);
  process.exit(summary.problems.length ? 1 : 0);
})().catch((e) => {
  log(`sdkLink: ${String((e && e.stack) || e).slice(0, 800)}`);
  status(`FAILED ${String((e && e.message) || e).slice(0, 120)}`);
  process.exit(2);
});
