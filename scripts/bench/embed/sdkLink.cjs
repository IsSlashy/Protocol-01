/**
 * sdkv2-2026-10-17, the headless end-to-end check of the SDK v2 on Solana devnet, against a local v2 build listing the
 * demo partner (examples/styx-sdk-demo) as its test integrator:
 *
 *  1. the sender, on the partner's page, clicks the Styx button; the frame has no balance for this site, so it opens the
 *     one light styx.cash tab (/embed/pair, founder pick "a styx.cash tab, once"): the sender's test wallet connects
 *     and signs once, the frame gets its balance (never the words on the partner's page);
 *  2. the same tab funds it: the frame asks for exactly what it lacks, the tab pays that request from the sender's own
 *     balance (it deposits the door it lacks, in the tab, never in the frame), then closes itself;
 *  3. once that payment is ready in the frame, the sender confirms: a claim link of AMOUNT SOL, shown in the frame only;
 *  4. a receiver opens the link on styx.cash/r (the claim page shows the amount), then on the partner's /r: the frame
 *     sets up the receiver's balance on that site through the same light tab (nothing to fund: it closes at once) and
 *     claims into it.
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
    events.push({ actor: name, phase, url: q.url(), body: buf ? buf.toString('latin1') : '', rpc: buf && buf.length < 200_000 ? rpcBody(buf.toString('utf8')) : false });
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  const watch = (p) => {
    p.on('console', (m) => { if (m.type() === 'error') fs.appendFileSync(path.join(NET, `console-${name}.log`), `${new Date().toISOString()} ${p.url().split('#')[0]} ${m.text().slice(0, 300)}
`); });
    p.on('pageerror', (e) => fs.appendFileSync(path.join(NET, `console-${name}.log`), `${new Date().toISOString()} pageerror ${String(e).slice(0, 300)}
`));
  };
  watch(page);
  ctx.on('page', watch);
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
/** the frame's text, from its own document */
const frameOf = (p) => p.frameLocator('iframe[src*="/embed/"]');
async function frameUntil(p, testid, ms, what) {
  const loc = frameOf(p).locator(`[data-testid=${testid}]`);
  await loc.first().waitFor({ timeout: ms }).catch(() => { throw new Error(`timeout: ${what}`); });
  return loc.first();
}
/** the frame's text for the log, long tokens cut */
const frameCard = async (p) => (await frameOf(p).locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').replace(/[A-Za-z0-9_-]{40,}/g, '<long>').slice(0, 400);
/**
 * The claim in the partner's /r frame (r9): one click; the frame itself says a payment still landing and tries again
 * (b7ca305f), so the page is never reloaded under it; a failure is shown with Try again, clicked here at most twice.
 * The frame is logged every minute while it works.
 */
async function claimInFrame(p, who) {
  const button = await frameUntil(p, 'embed-claim-button', 30 * 60_000, `${who}: the claim button`);
  const ready = Date.now() + 30 * 60_000;
  for (let i = 0; !(await button.isEnabled().catch(() => false)); i++) {
    if (Date.now() > ready) throw new Error(`timeout: ${who}: the claim button never enabled: ${await frameCard(p)}`);
    if (i % 20 === 0) log(`${who}: waiting for the claim button: ${await frameCard(p)}`);
    await p.waitForTimeout(3_000);
  }
  await button.click();
  log(`${who}: claim clicked`);
  const end = Date.now() + 20 * 60_000;
  for (let i = 0, retries = 0; ; i++) {
    if (await frameOf(p).locator('[data-testid=embed-claimed]').count().catch(() => 0)) return;
    if (await frameOf(p).locator('[data-testid=embed-claim-failed]').count().catch(() => 0)) {
      const why = await frameCard(p);
      if (++retries > 2) throw new Error(`${who}: the claim failed three times: ${why}`);
      log(`${who}: the claim failed, Try again (${retries}): ${why}`);
      await frameOf(p).locator('[data-testid=embed-retry]').click();
    }
    if (Date.now() > end) throw new Error(`timeout: ${who}: the claim: ${await frameCard(p)}`);
    if (i % 12 === 0) log(`${who}: claim: ${await frameCard(p)}`);
    await p.waitForTimeout(5_000);
  }
}
/**
 * The light styx.cash tab the frame opens (founder pick "a styx.cash tab, once"): the wallet, one signature, then, for
 * a payment, the funding of exactly what the frame lacks; the tab must close by itself.
 */
async function pairTab(p, who, fund) {
  const popup = p.waitForEvent('popup', { timeout: 60_000 });
  await (await frameUntil(p, 'embed-pair-start', 10 * 60_000, `${who}: the set-up button`)).click();
  const tab = await popup;
  const closed = tab.waitForEvent('close', { timeout: 60 * 60_000 }).then(() => true, () => false);
  await tab.waitForLoadState('domcontentloaded');
  // the wallet may reconnect by itself in a second tab of the same browser: click what is there, in order
  const phantom = tab.getByRole('button', { name: /Phantom/ }).first();
  const sign = tab.locator('[data-testid=pair-sign-button]');
  const wEnd = Date.now() + 2 * 60_000;
  for (let signed = false; !signed; ) {
    if (await sign.isVisible().catch(() => false)) {
      await sign.click();
      signed = true;
    } else if (await phantom.isVisible().catch(() => false)) await phantom.click().catch(() => {});
    else if (Date.now() > wEnd) throw new Error(`timeout: ${who}: no wallet step in the tab`);
    await tab.waitForTimeout(1_000);
  }
  log(`${who}: tab signed, the words go to the frame`);
  if (fund) {
    await tab.locator('[data-testid=pair-fund]').waitFor({ timeout: 30 * 60_000 });
    log(`${who}: the frame asked the tab for funds: ${(await tab.locator('[data-testid=pair-fund] p').first().innerText()).trim()}`);
    // one button with the amount (r3, r4: the whole send form hid a failed deposit); a fresh balance in the tab
    // deposits the door it lacks (one wallet signature, in the tab), then pays the frame's request
    const fundButton = tab.locator('[data-testid=pair-fund-button]');
    const end = Date.now() + 20 * 60_000;
    for (let i = 0; !((await fundButton.isVisible().catch(() => false)) && (await fundButton.isEnabled().catch(() => false))); i++) {
      if (Date.now() > end) throw new Error(`timeout: ${who}: the tab never offered to fund`);
      if (i % 10 === 0) log(`${who}: tab before funding: ${(await tab.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').replace(/[A-Za-z0-9_-]{40,}/g, '<long>').slice(0, 400)}`);
      await tab.waitForTimeout(3_000);
    }
    log(`${who}: tab button: ${(await fundButton.innerText()).trim()}`);
    await fundButton.click();
    log(`${who}: tab funding started`);
    // what the tab says while it funds, once a minute, until it closes; a hard deadline instead of the 1 to 6 h a
    // second door could wait (WP10f item 2): the run fails and says why
    const deadline = Date.now() + 25 * 60_000;
    let shut = false;
    closed.then(() => { shut = true; });
    while (!shut) {
      if (Date.now() > deadline) throw new Error(`${who}: the tab still funding after 25 min`);
      const text = await tab.locator('[data-testid=pair-fund]').innerText().catch(() => '');
      if (text) log(`${who}: tab: ${text.replace(/\s+/g, ' ').replace(/[A-Za-z0-9_-]{40,}/g, '<long>').slice(0, 600)}`);
      // a stop or a wallet too low is said in the tab: fail at once with its words, never wait out the deadline
      const stop = await tab.locator('[data-testid=pair-fund-failed], [data-testid=pair-fund-low]').first().innerText().catch(() => '');
      if (stop) throw new Error(`${who}: the tab stopped funding: ${stop.trim().slice(0, 300)}`);
      await new Promise((r) => setTimeout(r, 30_000));
    }
  }
  if (!(await closed)) throw new Error(`${who}: the tab did not close by itself`);
  log(`${who}: the tab closed by itself`);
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
  status('sender-tab');
  // a sender profile whose frame already holds a balance for this site (a copy of an earlier run's) needs no tab
  const first = await Promise.race([
    frameUntil(S.page, 'embed-pair-start', 15 * 60_000, 'sender: the set-up button').then(() => 'pair'),
    frameUntil(S.page, 'embed-link', 15 * 60_000, 'sender: the link card').then(() => 'card'),
  ]);
  if (first === 'pair') await pairTab(S.page, 'sender', true);
  else log('sender: the frame already holds a balance for this site, no tab');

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
  // r2 (2026-10-17): a click right after a scroll or a refocus came before the gate re-armed and was refused. Give the
  // frame real focus and sight first: the page to the front, the button scrolled into view, a click on the frame's own
  // gate line (focus, no action), then the gate armed for 1.5 s without a break; a refused click is said and retried
  for (let attempt = 1; ; attempt++) {
    await S.page.bringToFront();
    await confirm.scrollIntoViewIfNeeded();
    await frameOf(S.page).locator('[data-testid=embed-balance]').click().catch(() => {});
    await confirm.scrollIntoViewIfNeeded();
    let armedSince = 0;
    const gEnd = Date.now() + 60_000;
    while (Date.now() < gEnd) {
      const g = await confirm.getAttribute('data-gate');
      if (g === 'armed') {
        armedSince ||= Date.now();
        if (Date.now() - armedSince >= 1_500) break;
      } else armedSince = 0;
      await S.page.waitForTimeout(250);
    }
    log(`sender: gate ${await confirm.getAttribute('data-gate')} before click ${attempt}`);
    await confirm.click();
    await S.page.waitForTimeout(1_500);
    const after = await confirm.getAttribute('data-gate').catch(() => 'gone');
    const sending = await frameOf(S.page).locator('[data-testid=embed-sent]').count().catch(() => 0);
    if (after !== 'refused' || sending) break;
    log(`sender: click ${attempt} refused by the gate (shown in the frame), again`);
    if (attempt >= 3) throw new Error('the gate refused three clicks');
  }
  // after the click too: what the frame says every 30 s until the link shows; a stop it states fails the run at once
  const linkEnd = Date.now() + 15 * 60_000;
  for (;;) {
    if (await frameOf(S.page).locator('[data-testid=embed-link-url]').count().catch(() => 0)) break;
    const card = await frameOf(S.page).locator('body').innerText().catch(() => '');
    log(`sender: after the click: ${card.replace(/\s+/g, ' ').replace(/[A-Za-z0-9_-]{40,}/g, '<long>').slice(0, 500)}`);
    if (/did not go through|Not sent yet/.test(card)) throw new Error(`sender: the frame stopped: ${card.replace(/\s+/g, ' ').slice(0, 300)}`);
    if (Date.now() > linkEnd) throw new Error('timeout: sender: the link');
    await S.page.waitForTimeout(30_000);
  }
  const urlEl = await frameUntil(S.page, 'embed-link-url', 60_000, 'sender: the link');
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
  await pairTab(R.page, 'receiver', false);
  status('receiver-claim');
  await claimInFrame(R.page, 'receiver');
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
