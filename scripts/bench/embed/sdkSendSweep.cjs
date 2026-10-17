/**
 * sdkv2-2026-10-17, the headless devnet check of the two features the founder asked for after r7, in one run:
 *  1. the receiver's /app gives its Styx address;
 *  2. the sender, on the partner page, pays that address directly (send): the frame's light tab sets up the site's
 *     balance and funds it with one button, the frame shows the amount and the recipient, the user confirms;
 *  3. the sender pays a link from the same site (the same tab funds it again, from the main balance);
 *  4. the receiver claims it on the partner's /r into the receiver's balance on that site;
 *  5. the receiver's /app finds that partner balance from the 24 words and moves it into the main balance.
 * FAILS unless the partner pages got statuses alone, no request carried the link's secret, and both payments, the
 * claim and the sweep landed.
 *
 *   PLAYWRIGHT_CORE=<path> node scripts/bench/embed/sdkSendSweep.cjs --base <styx origin> --demo <partner origin>  *     --net <dir> --sender <devnet key file> --receiver <devnet key file> [--send-amount 0.00225] [--amount 0.004]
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
const AMOUNT = arg('amount', '0.004');
const SEND_AMOUNT = arg('send-amount', '0.00225');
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

/** the frame's confirm, given real focus and sight first (r2), then the frame read every 30 s until `doneId` shows */
async function confirmAndWait(p, who, doneId) {
  const confirm = await frameUntil(p, 'embed-confirm', 10 * 60_000, `${who}: the confirm button`);
  const ready = Date.now() + 30 * 60_000;
  for (let i = 0; !(await confirm.isEnabled()); i++) {
    if (Date.now() > ready) throw new Error(`timeout: ${who}: the confirm never enabled`);
    if (i % 20 === 0) log(`${who}: waiting for the confirm: ${(await frameOf(p).locator('[data-testid=embed-link]').innerText().catch(() => '')).replace(/\s+/g, ' ').replace(/[A-Za-z0-9_-]{40,}/g, '<long>').slice(0, 240)}`);
    await p.bringToFront();
    await frameOf(p).locator('[data-testid=embed-link]').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await p.waitForTimeout(3_000);
  }
  for (let attempt = 1; ; attempt++) {
    await p.bringToFront();
    await confirm.scrollIntoViewIfNeeded();
    await frameOf(p).locator('[data-testid=embed-balance]').click().catch(() => {});
    await confirm.scrollIntoViewIfNeeded();
    let armedSince = 0;
    const gEnd = Date.now() + 60_000;
    while (Date.now() < gEnd) {
      if ((await confirm.getAttribute('data-gate')) === 'armed') {
        armedSince ||= Date.now();
        if (Date.now() - armedSince >= 1_500) break;
      } else armedSince = 0;
      await p.waitForTimeout(250);
    }
    log(`${who}: gate ${await confirm.getAttribute('data-gate')} before click ${attempt}`);
    await confirm.click();
    await p.waitForTimeout(1_500);
    if ((await confirm.getAttribute('data-gate').catch(() => 'gone')) !== 'refused') break;
    log(`${who}: click ${attempt} refused by the gate (shown in the frame), again`);
    if (attempt >= 3) throw new Error(`${who}: the gate refused three clicks`);
  }
  const end = Date.now() + 15 * 60_000;
  for (;;) {
    if (await frameOf(p).locator(`[data-testid=${doneId}]`).count().catch(() => 0)) return;
    const card = await frameOf(p).locator('body').innerText().catch(() => '');
    log(`${who}: after the click: ${card.replace(/\s+/g, ' ').replace(/[A-Za-z0-9_-]{40,}/g, '<long>').slice(0, 400)}`);
    if (/did not go through|Not sent yet|is not a Styx address|another amount/.test(card)) throw new Error(`${who}: the frame stopped: ${card.replace(/\s+/g, ' ').slice(0, 300)}`);
    if (Date.now() > end) throw new Error(`timeout: ${who}: ${doneId}`);
    await p.waitForTimeout(30_000);
  }
}

/** the frame's first screen: the set-up tab when it holds no balance for the site, else the payment card */
async function setUpOrFund(p, who) {
  // either screen first; the payment card of a short balance carries the same set-up button for its funding
  await Promise.race([
    frameUntil(p, 'embed-pair-start', 20 * 60_000, `${who}: the set-up button`),
    frameUntil(p, 'embed-confirm', 20 * 60_000, `${who}: the confirm`),
  ]);
  await p.waitForTimeout(3_000);
  if (await frameOf(p).locator('[data-testid=embed-pair-start]').count().catch(() => 0)) await pairTab(p, who, true);
}

/** /app in the receiver's browser: the wallet, the keys' signature, the balance line */
async function openApp(page, who) {
  await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4_000);
  await page.locator('button.styx-lang-option[lang=en]').click({ timeout: 30_000 }).catch(() => {});
  const phantom = page.getByRole('button', { name: /Phantom/ }).first();
  const sign = page.getByRole('button', { name: /Sign to create your keys/ });
  const end = Date.now() + 2 * 60_000;
  for (let signed = false; !signed; ) {
    if (await sign.isVisible().catch(() => false)) {
      await sign.click();
      signed = true;
    } else if (await phantom.isVisible().catch(() => false)) await phantom.click().catch(() => {});
    else if (Date.now() > end) throw new Error(`timeout: ${who}: no wallet step on /app`);
    await page.waitForTimeout(1_500);
  }
  await until(page, /PRIVATE BALANCE\s+[\d.]+ SOL/, 15 * 60_000, `${who}: /app balance`);
}

(async () => {
  const t0 = Date.now();
  const S = await person('S', SENDER);
  const R = await person('R', RECEIVER);
  log(`sender ${S.kp.publicKey.toBase58()} receiver ${R.kp.publicKey.toBase58()} send ${SEND_AMOUNT} link ${AMOUNT}`);

  // 1. the receiver's Styx address, from /app (a fresh balance there)
  status('receiver-address');
  await openApp(R.page, 'receiver');
  await R.page.getByRole('button', { name: 'RECEIVE' }).click();
  await R.page.locator('[data-testid=v2-address-full] > summary').click();
  const address = (await R.page.locator('[data-testid=v2-address-full]').innerText()).split('\n').map((s) => s.trim()).find((s) => s.length > 200);
  if (!address) throw new Error('no Styx address on the receiver page');
  log(`receiver: Styx address ready (${address.length} characters, not printed)`);

  // 2. a direct send from the sender's frame to that Styx address: set-up tab, one-button funding, confirm
  status('sender-send');
  await S.page.goto(`${DEMO}/?amount=${encodeURIComponent(AMOUNT)}&sendAmount=${encodeURIComponent(SEND_AMOUNT)}&to=${encodeURIComponent(address)}`, { waitUntil: 'load' });
  await S.page.locator('#styx-send').locator('button').click();
  await setUpOrFund(S.page, 'sender send');
  const recipient = await frameUntil(S.page, 'embed-recipient', 30 * 60_000, 'sender: the recipient line');
  log(`sender: the frame shows ${(await recipient.innerText()).trim()}`);
  await confirmAndWait(S.page, 'sender send', 'embed-paid');
  log('sender: the direct send landed');
  await frameOf(S.page).locator('[data-testid=embed-close]').click();
  await S.page.waitForTimeout(2_000);
  const sendStatus = (await S.page.locator('#send-status').innerText()).trim();

  // 3. a link from the same site: the balance is spent, so the same light tab funds it again from the main balance
  status('sender-link');
  await S.page.locator('#styx-pay').locator('button').click();
  await setUpOrFund(S.page, 'sender link');
  await confirmAndWait(S.page, 'sender link', 'embed-link-url');
  let link = '';
  for (let i = 0; i < 60 && !/\/r#[A-Za-z0-9_-]{43}$/.test(link); i++) {
    link = (await frameOf(S.page).locator('[data-testid=embed-link-url]').innerText()).trim();
    await S.page.waitForTimeout(2_000);
  }
  if (!/\/r#[A-Za-z0-9_-]{43}$/.test(link)) throw new Error('no short link in the frame');
  const secret = link.slice(link.indexOf('#') + 1);
  log(`sender: link ready on ${new URL(link).origin} (secret not printed)`);
  await frameOf(S.page).locator('[data-testid=embed-close]').click();
  await S.page.waitForTimeout(2_000);
  const linkStatus = (await S.page.locator('#status').innerText()).trim();
  const senderMessages = await S.page.evaluate(() => window.__styxMessages);

  // 4. the receiver claims it on the partner's /r into the receiver's balance on that site
  status('receiver-claim');
  await R.page.goto(`${DEMO}/r#${secret}`, { waitUntil: 'load' });
  await pairTab(R.page, 'receiver', false);
  await claimInFrame(R.page, 'receiver');
  log('receiver: claimed into the balance on the partner site');
  const receiverMessages = await R.page.evaluate(() => window.__styxMessages);

  // 5. /app: the receiver finds that partner balance from the 24 words and moves it into the main balance
  status('receiver-sweep');
  await openApp(R.page, 'receiver');
  await R.page.locator('[data-testid=v2-advanced] > summary').click();
  await R.page.locator('[data-testid=v2-partner-look]').click({ timeout: 60_000 });
  const sweepBtn = R.page.locator('[data-testid=v2-partner-sweep]');
  const sEnd = Date.now() + 30 * 60_000;
  for (let i = 0; !(await sweepBtn.isVisible().catch(() => false)); i++) {
    if (Date.now() > sEnd) throw new Error('timeout: the partner balance never offered a sweep');
    if (i % 10 === 0) log(`receiver: /app partner balances: ${(await R.page.locator('[data-testid=v2-partner-balances]').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)}`);
    await R.page.waitForTimeout(6_000);
  }
  log(`receiver: ${(await R.page.locator('[data-testid=v2-partner-test]').innerText()).replace(/\s+/g, ' ')}`);
  await sweepBtn.click();
  const mEnd = Date.now() + 20 * 60_000;
  for (let i = 0; !(await R.page.locator('[data-testid=v2-partner-moved]').isVisible().catch(() => false)); i++) {
    if (Date.now() > mEnd) throw new Error('timeout: the sweep never landed');
    const row = (await R.page.locator('[data-testid=v2-partner-test]').innerText().catch(() => '')).replace(/\s+/g, ' ');
    if (i % 5 === 0) log(`receiver: sweep: ${row.slice(0, 300)}`);
    if (/did not work/.test(row)) throw new Error(`the sweep stopped: ${row.slice(0, 300)}`);
    await R.page.waitForTimeout(6_000);
  }
  log(`receiver: ${(await R.page.locator('[data-testid=v2-partner-moved]').innerText()).trim()}`);
  status('verdict');

  const problems = [];
  const statuses = (msgs) => msgs.map((m) => (m.data && m.data.type === 'styx:status' ? m.data.status : m.data && m.data.type));
  const check = (who, msgs, want) => {
    if (JSON.stringify(statuses(msgs)) !== JSON.stringify(want)) problems.push(`${who}: the partner page got ${JSON.stringify(statuses(msgs))}, not ${JSON.stringify(want)}`);
    for (const m of msgs) {
      if (m.origin !== BASE) problems.push(`${who}: a message from ${m.origin}`);
      const keys = Object.keys(m.data || {}).sort().join(',');
      if (!['type,v', 'id,status,type,v'].includes(keys)) problems.push(`${who}: a message with ${keys}`);
    }
  };
  check('sender', senderMessages, ['styx:ready', 'sent', 'closed', 'styx:ready', 'sent', 'closed']);
  check('receiver', receiverMessages, ['styx:ready', 'claimed']);
  if (sendStatus !== '{"status":"sent"}') problems.push(`send status ${sendStatus}`);
  if (linkStatus !== '{"status":"sent"}') problems.push(`link status ${linkStatus}`);
  const all = JSON.stringify([senderMessages, receiverMessages]);
  for (const s of [secret, address, 'styx-claim', S.kp.publicKey.toBase58(), R.kp.publicKey.toBase58()]) if (all.includes(s)) problems.push('a partner message carries a secret, the address or a wallet');
  for (const e of events) {
    let u;
    try { u = new URL(e.url); } catch { continue; }
    if (e.url.includes(secret) || e.body.includes(secret)) problems.push(`the secret in a request: ${e.actor} ${e.phase} ${u.host}${u.pathname}`);
    if (/^(data|blob|chrome-extension):$/.test(u.protocol)) continue;
    if (/helius-rpc\.com$/i.test(u.hostname) || (e.rpc && u.host !== BASE_HOST)) problems.push(`third-party RPC ${e.actor} ${e.phase} ${u.host}`);
    if (/\/_vercel\//.test(u.pathname)) problems.push(`analytics ${e.actor} ${e.phase}`);
    if (u.host !== BASE_HOST && u.host !== DEMO_HOST) problems.push(`another host ${e.actor} ${e.phase} ${u.host}`);
  }
  const summary = { base: BASE, demo: DEMO, sendAmount: SEND_AMOUNT, linkAmount: AMOUNT, sender: S.kp.publicKey.toBase58(), receiver: R.kp.publicKey.toBase58(), seconds: Math.round((Date.now() - t0) / 1000), sender_statuses: statuses(senderMessages), receiver_statuses: statuses(receiverMessages), requests: events.length, problems: [...new Set(problems)] };
  fs.writeFileSync(path.join(NET, 'verdict.json'), JSON.stringify(summary, null, 1));
  log(`send ${sendStatus}, link ${linkStatus}, receiver claimed and swept; ${events.length} requests; ${summary.problems.length} problems`);
  for (const p of summary.problems) log(`PROBLEM ${p}`);
  status(summary.problems.length ? 'FAILED' : 'PASSED');
  await Promise.all([S.ctx.close(), R.ctx.close()]);
  process.exit(summary.problems.length ? 1 : 0);
})().catch((e) => {
  log(`sdkSendSweep: ${String((e && e.stack) || e).slice(0, 800)}`);
  status(`FAILED ${String((e && e.message) || e).slice(0, 120)}`);
  process.exit(2);
});
