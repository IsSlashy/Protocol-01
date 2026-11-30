import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { SignJWT, createLocalJWKSet, errors, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import {
  AUDIENCE, ISSUER, OWNER_ID, PROJECT_ID, SUBJECT,
  bucketsFrom, createAuth, createBucket, createHandler, staticTokenFrom, waitReady,
} from './server.mjs';

const TOKEN = 'ab'.repeat(32);
const tokenError = () => new errors.JWSSignatureVerificationFailed();

async function oidc() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const sign = async (claims = {}, { exp = '1h', sub = SUBJECT, aud = AUDIENCE, iss = ISSUER } = {}) => {
    let j = new SignJWT({ project_id: PROJECT_ID, owner_id: OWNER_ID, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuedAt().setIssuer(iss).setAudience(aud).setSubject(sub);
    j = typeof exp === 'number' ? j.setExpirationTime(exp) : j.setExpirationTime(exp);
    return 'Bearer ' + await j.sign(privateKey);
  };
  return { keys, sign };
}

// F11: the static bearer only behind the explicit non-production flag
test('static token: absent flag ignores the token', () => {
  assert.equal(staticTokenFrom({ STYX_ENVELOPE_WORKER_TOKEN: TOKEN }), null);
  assert.equal(staticTokenFrom({ STYX_ENVELOPE_WORKER_TOKEN: TOKEN, STYX_RELAY_STATIC_TOKEN: '' }), null);
  assert.equal(staticTokenFrom({}), null);
});

test('static token: flag on a non-production environment returns the token', () => {
  assert.equal(staticTokenFrom({ STYX_ENVELOPE_WORKER_TOKEN: TOKEN, STYX_RELAY_STATIC_TOKEN: 'nonproduction', RAILWAY_ENVIRONMENT_NAME: 'staging' }), TOKEN);
  assert.equal(staticTokenFrom({ STYX_ENVELOPE_WORKER_TOKEN: TOKEN, STYX_RELAY_STATIC_TOKEN: 'nonproduction' }), TOKEN);
});

test('static token: flag on production refuses to start', () => {
  assert.throws(() => staticTokenFrom({ STYX_ENVELOPE_WORKER_TOKEN: TOKEN, STYX_RELAY_STATIC_TOKEN: 'nonproduction', RAILWAY_ENVIRONMENT_NAME: 'production' }), /production/);
  assert.throws(() => staticTokenFrom({ STYX_ENVELOPE_WORKER_TOKEN: TOKEN, STYX_RELAY_STATIC_TOKEN: 'nonproduction', RAILWAY_ENVIRONMENT_NAME: 'staging', RAILWAY_PUBLIC_DOMAIN: new URL(AUDIENCE).host }), /production/);
});

test('static token: other flag values and weak tokens refuse to start', () => {
  assert.throws(() => staticTokenFrom({ STYX_ENVELOPE_WORKER_TOKEN: TOKEN, STYX_RELAY_STATIC_TOKEN: '1' }), /nonproduction/);
  assert.throws(() => staticTokenFrom({ STYX_ENVELOPE_WORKER_TOKEN: 'short', STYX_RELAY_STATIC_TOKEN: 'nonproduction' }), /token/);
  assert.throws(() => staticTokenFrom({ STYX_RELAY_STATIC_TOKEN: 'nonproduction' }), /token/);
});

test('auth without the flag: the static bearer is refused, OIDC passes', async () => {
  const { keys, sign } = await oidc();
  const auth = createAuth({ keys, staticToken: staticTokenFrom({ STYX_ENVELOPE_WORKER_TOKEN: TOKEN }) });
  assert.equal(await auth.check('Bearer ' + TOKEN), false);
  assert.equal(await auth.check(await sign()), true);
});

test('auth with the flag: the static bearer passes, a near miss does not', async () => {
  const { keys } = await oidc();
  const auth = createAuth({ keys, staticToken: TOKEN });
  assert.equal(await auth.check('Bearer ' + TOKEN), true);
  assert.equal(await auth.check('Bearer ' + 'ac'.repeat(32)), false);
  assert.equal(await auth.check(TOKEN), false);
});

test('auth: wrong subject, audience, issuer, project, owner or expired token are refused', async () => {
  const { keys, sign } = await oidc();
  const auth = createAuth({ keys });
  const past = Math.floor(Date.now() / 1000) - 60;
  for (const h of [
    await sign({}, { sub: 'owner:domain-expansion:project:protocol-01:environment:preview' }),
    await sign({}, { aud: 'https://other.example' }),
    await sign({}, { iss: 'https://oidc.vercel.com/other' }),
    await sign({ project_id: 'prj_other' }),
    await sign({ owner_id: 'team_other' }),
    await sign({}, { exp: past }),
  ]) assert.equal(await auth.check(h), false);
  for (const h of [undefined, '', 'Basic x', 'Bearer ' + 'x'.repeat(8000)]) assert.equal(await auth.check(h), false);
});

test('auth: a refused header is cached and costs no second verification', async () => {
  const { keys } = await oidc();
  let t = 0;
  let calls = 0;
  const auth = createAuth({ keys, now: () => t, negativeMs: 1000, verify: async () => { calls++; throw tokenError(); } });
  assert.equal(await auth.check('Bearer junk'), false);
  assert.equal(await auth.check('Bearer junk'), false);
  assert.equal(calls, 1);
  assert.equal(auth.stats.refusedCached, 1);
  t = 1000;
  assert.equal(await auth.check('Bearer junk'), false);
  assert.equal(calls, 2);
});

test('auth: a good token is cached until its expiry, capped by positiveMs', async () => {
  let t = 0;
  let calls = 0;
  const verify = async () => { calls++; return { payload: { project_id: PROJECT_ID, owner_id: OWNER_ID, exp: 10 } }; };
  const auth = createAuth({ keys: null, now: () => t, verify, positiveMs: 4000 });
  assert.equal(await auth.check('Bearer good'), true);
  t = 3999;
  assert.equal(await auth.check('Bearer good'), true);
  assert.equal(calls, 1);
  t = 4000;
  assert.equal(await auth.check('Bearer good'), true);
  assert.equal(calls, 2);
  // exp (10 s) comes before positiveMs (60 s): the cache ends at exp
  let u = 0;
  calls = 0;
  const byExp = createAuth({ keys: null, now: () => u, verify, positiveMs: 60_000 });
  await byExp.check('Bearer good');
  u = 9999;
  await byExp.check('Bearer good');
  assert.equal(calls, 1);
  u = 10_000;
  await byExp.check('Bearer good');
  assert.equal(calls, 2);
});

test('auth: an expired cached token is verified again', async () => {
  let t = 0;
  let calls = 0;
  const verify = async () => { calls++; if (t >= 10_000) throw new errors.JWTExpired('expired', {}); return { payload: { project_id: PROJECT_ID, owner_id: OWNER_ID, exp: 10 } }; };
  const auth = createAuth({ keys: null, now: () => t, verify, positiveMs: 60_000 });
  assert.equal(await auth.check('Bearer good'), true);
  t = 10_000;
  assert.equal(await auth.check('Bearer good'), false);
  assert.equal(calls, 2);
});

test('auth: the caches are bounded', async () => {
  const auth = createAuth({ keys: null, max: 4, verify: async () => { throw tokenError(); } });
  for (let i = 0; i < 20; i++) await auth.check('Bearer junk' + i);
  assert.equal(auth.sizes().bad, 4);
});

test('auth: new headers wait on the verify bucket, cached good tokens do not', async () => {
  let t = 0;
  const verifyBucket = createBucket({ perMinute: 60, burst: 2, now: () => t });
  let calls = 0;
  const verify = async (jwt) => { calls++; if (jwt !== 'good') throw tokenError(); return { payload: { project_id: PROJECT_ID, owner_id: OWNER_ID, exp: 1e6 } }; };
  const auth = createAuth({ keys: null, now: () => t, verify, verifyBucket });
  assert.equal(await auth.check('Bearer good'), true);
  assert.equal(await auth.check('Bearer bad1'), false);
  assert.equal(await auth.check('Bearer bad2'), false);
  assert.equal(calls, 2);
  assert.equal(auth.stats.throttled, 1);
  assert.equal(await auth.check('Bearer good'), true);
  t = 1000;
  assert.equal(await auth.check('Bearer bad3'), false);
  assert.equal(calls, 3);
});

test('bucket: burst, refill and cap', () => {
  let t = 0;
  const b = createBucket({ perMinute: 60, burst: 3, now: () => t });
  assert.deepEqual([b.take(), b.take(), b.take(), b.take()], [true, true, true, false]);
  t = 999;
  assert.equal(b.take(), false);
  t = 2000;
  assert.deepEqual([b.take(), b.take(), b.take()], [true, true, false]);
  t = 1_000_000;
  assert.equal(b.level(), 0);
  b.take();
  assert.equal(b.level(), 2);
  assert.throws(() => createBucket({ perMinute: 0, burst: 1 }));
  assert.throws(() => createBucket({ perMinute: 1, burst: 0 }));
});

test('bucketsFrom: defaults and overrides; bad values refuse to start', () => {
  const t = 0;
  const d = bucketsFrom({}, () => t);
  let n = 0;
  while (d['/api/v2/ohttp'].take()) n++;
  assert.equal(n, 100);
  n = 0;
  while (d['/api/v2/pow'].take()) n++;
  assert.equal(n, 40);
  n = 0;
  while (d.verify.take()) n++;
  assert.equal(n, 30);
  const o = bucketsFrom({ STYX_RELAY_OHTTP_BURST: '2', STYX_RELAY_POW_BURST: '1' }, () => t);
  assert.deepEqual([o['/api/v2/ohttp'].take(), o['/api/v2/ohttp'].take(), o['/api/v2/ohttp'].take()], [true, true, false]);
  assert.deepEqual([o['/api/v2/pow'].take(), o['/api/v2/pow'].take()], [true, false]);
  for (const v of ['0', '-1', '1.5', 'x']) assert.throws(() => bucketsFrom({ STYX_RELAY_OHTTP_PER_MINUTE: v }), /positive whole/);
});

test('waitReady: true on the first good probe, false after the tries, a throw counts as a miss', async () => {
  const sleeps = [];
  const sleep = async ms => { sleeps.push(ms); };
  const answers = [false, undefined, true];
  let calls = 0;
  const probe = async () => { calls++; const a = answers.shift(); if (a === undefined) throw new Error('down'); return a; };
  assert.equal(await waitReady(probe, { tries: 5, delayMs: 7, sleep }), true);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [7, 7]);
  sleeps.length = 0;
  calls = 0;
  assert.equal(await waitReady(async () => { calls++; return false; }, { tries: 3, delayMs: 1, sleep }), false);
  assert.equal(calls, 3);
  assert.equal(sleeps.length, 2);
});

async function serve(handler) {
  const server = createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise(r => server.close(r)) };
}

function fakeInner() {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body });
    return new Response(new Uint8Array(32), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  };
  return { seen, fetchImpl };
}

test('handler: /healthz is static and never calls the inner worker', async () => {
  const inner = fakeInner();
  const auth = createAuth({ keys: null, verify: async () => { throw tokenError(); } });
  const s = await serve(createHandler({ auth, buckets: {}, active: true, inner: 'http://inner', fetchImpl: inner.fetchImpl }));
  try {
    const r = await fetch(s.base + '/healthz');
    assert.equal(r.status, 200);
    assert.equal((await r.arrayBuffer()).byteLength, 0);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(inner.seen.length, 0);
  } finally { await s.close(); }
});

test('handler: unauthenticated requests get 403 and leave the buckets full', async () => {
  const inner = fakeInner();
  let t = 0;
  const buckets = bucketsFrom({ STYX_RELAY_OHTTP_BURST: '1' }, () => t);
  const auth = createAuth({ keys: null, verify: async () => { throw tokenError(); } });
  const s = await serve(createHandler({ auth, buckets, active: true, inner: 'http://inner', fetchImpl: inner.fetchImpl }));
  try {
    for (let i = 0; i < 3; i++) {
      const r = await fetch(s.base + '/api/v2/ohttp', { method: 'POST', body: 'x', headers: { authorization: 'Bearer nope' + i } });
      assert.equal(r.status, 403);
    }
    assert.equal(buckets['/api/v2/ohttp'].level(), 1);
    assert.equal(inner.seen.length, 0);
  } finally { await s.close(); }
});

test('handler: ohttp and pow over their buckets answer 429; relay is not limited', async () => {
  const inner = fakeInner();
  let t = 0;
  const buckets = bucketsFrom({ STYX_RELAY_OHTTP_BURST: '2', STYX_RELAY_POW_BURST: '1' }, () => t);
  const auth = createAuth({ keys: null, staticToken: TOKEN });
  const s = await serve(createHandler({ auth, buckets, active: true, inner: 'http://inner', fetchImpl: inner.fetchImpl }));
  const authorization = 'Bearer ' + TOKEN;
  try {
    const post = () => fetch(s.base + '/api/v2/ohttp', { method: 'POST', body: 'abc', headers: { authorization, 'x-styx-pow': 'sol' } });
    assert.deepEqual([(await post()).status, (await post()).status], [200, 200]);
    const limited = await post();
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '1');
    const pow = () => fetch(s.base + '/api/v2/pow', { headers: { authorization } });
    assert.deepEqual([(await pow()).status, (await pow()).status], [200, 429]);
    for (let i = 0; i < 5; i++) assert.equal((await fetch(s.base + '/api/v2/relay', { headers: { authorization } })).status, 200);
    assert.equal(inner.seen.length, 2 + 1 + 5);
    assert.equal(inner.seen[0].url, 'http://inner/api/v2/ohttp');
    assert.equal(inner.seen[0].headers['content-type'], 'message/ohttp-req');
    assert.equal(inner.seen[0].headers['x-styx-pow'], 'sol');
    assert.equal(Buffer.from(inner.seen[0].body).toString(), 'abc');
    t = 60_000;
    assert.equal((await post()).status, 200);
  } finally { await s.close(); }
});

test('handler: unknown route 404, wrong method 404, inactive 503, GET body 413, POST over 256 KiB 413', async () => {
  const inner = fakeInner();
  const auth = createAuth({ keys: null, staticToken: TOKEN });
  const authorization = 'Bearer ' + TOKEN;
  const on = await serve(createHandler({ auth, buckets: bucketsFrom({}), active: true, inner: 'http://inner', fetchImpl: inner.fetchImpl }));
  const off = await serve(createHandler({ auth, buckets: bucketsFrom({}), active: false, inner: 'http://inner', fetchImpl: inner.fetchImpl }));
  try {
    assert.equal((await fetch(on.base + '/api/v2/mirror?last=1', { headers: { authorization } })).status, 404);
    assert.equal((await fetch(on.base + '/api/v2/ohttp', { headers: { authorization } })).status, 404);
    assert.equal((await fetch(off.base + '/api/v2/relay', { headers: { authorization } })).status, 503);
    assert.equal((await fetch(off.base + '/healthz')).status, 200);
    const big = await fetch(on.base + '/api/v2/ohttp', { method: 'POST', body: new Uint8Array(256 * 1024 + 1), headers: { authorization } });
    assert.equal(big.status, 413);
    assert.equal(inner.seen.length, 0);
  } finally { await on.close(); await off.close(); }
});

test('handler: an inner failure answers 502', async () => {
  const auth = createAuth({ keys: null, staticToken: TOKEN });
  const s = await serve(createHandler({ auth, buckets: bucketsFrom({}), active: true, inner: 'http://inner', fetchImpl: async () => { throw new Error('down'); } }));
  try {
    assert.equal((await fetch(s.base + '/api/v2/relay', { headers: { authorization: 'Bearer ' + TOKEN } })).status, 502);
  } finally { await s.close(); }
});

test('handler: a real OIDC token reaches the inner worker', async () => {
  const { keys, sign } = await oidc();
  const inner = fakeInner();
  const auth = createAuth({ keys });
  const s = await serve(createHandler({ auth, buckets: bucketsFrom({}), active: true, inner: 'http://inner', fetchImpl: inner.fetchImpl }));
  try {
    assert.equal((await fetch(s.base + '/api/v2/relay', { headers: { authorization: await sign() } })).status, 200);
    assert.equal((await fetch(s.base + '/api/v2/relay', { headers: { authorization: 'Bearer ' + TOKEN } })).status, 403);
  } finally { await s.close(); }
});

// lead review of 68cbcaf0: (a) only token failures are cached, (b) an empty verify bucket is 429, not 403
test('auth: a key-set failure is retryable and never cached; the same token passes once the key set answers', async () => {
  const { keys, sign } = await oidc();
  const header = await sign();
  let fail = [new errors.JWKSTimeout(), new TypeError('fetch failed'), new errors.JWKSNoMatchingKey(), new errors.JWKSInvalid('bad set')];
  let calls = 0;
  const flaky = async (protectedHeader, token) => {
    const e = fail.shift();
    if (e) throw e;
    return keys(protectedHeader, token);
  };
  const auth = createAuth({ keys: flaky, verify: async (jwt, k, o) => { calls++; return jwtVerify(jwt, k, o); } });
  for (let i = 0; i < 4; i++) assert.equal(await auth.verdict(header), 'unavailable');
  assert.equal(auth.sizes().bad, 0);
  assert.equal(auth.stats.unavailable, 4);
  assert.equal(await auth.verdict(header), 'ok');
  assert.equal(calls, 5);
  fail = [];
});

test('auth: real token failures from jose are refused and cached', async () => {
  const { keys, sign } = await oidc();
  let calls = 0;
  const auth = createAuth({ keys, verify: async (jwt, k, o) => { calls++; return jwtVerify(jwt, k, o); } });
  const other = await oidc();
  const past = Math.floor(Date.now() / 1000) - 60;
  for (const h of [await sign({}, { aud: 'https://other.example' }), await sign({}, { exp: past }), await other.sign(), 'Bearer not.a.jwt', await sign({ project_id: 'prj_other' })]) {
    assert.equal(await auth.verdict(h), 'refused');
    assert.equal(await auth.verdict(h), 'refused');
  }
  assert.equal(calls, 5);
  assert.equal(auth.sizes().bad, 5);
});

test('auth: an empty verify bucket answers throttled, not refused, and caches nothing', async () => {
  const verifyBucket = createBucket({ perMinute: 1, burst: 1, now: () => 0 });
  const verify = async () => { throw tokenError(); };
  const auth = createAuth({ keys: null, verify, verifyBucket, now: () => 0 });
  assert.equal(await auth.verdict('Bearer a'), 'refused');
  assert.equal(await auth.verdict('Bearer b'), 'throttled');
  assert.equal(auth.sizes().bad, 1);
});

test('handler: throttled answers 429, a key-set failure 503, both with retry-after and before any bucket', async () => {
  const inner = fakeInner();
  const buckets = bucketsFrom({ STYX_RELAY_OHTTP_BURST: '1' });
  const throttled = { verdict: async () => 'throttled' };
  const down = { verdict: async () => 'unavailable' };
  const a = await serve(createHandler({ auth: throttled, buckets, active: true, inner: 'http://inner', fetchImpl: inner.fetchImpl }));
  const b = await serve(createHandler({ auth: down, buckets, active: true, inner: 'http://inner', fetchImpl: inner.fetchImpl }));
  try {
    const r1 = await fetch(a.base + '/api/v2/ohttp', { method: 'POST', body: 'x', headers: { authorization: 'Bearer x' } });
    assert.equal(r1.status, 429);
    assert.equal(r1.headers.get('retry-after'), '1');
    const r2 = await fetch(b.base + '/api/v2/ohttp', { method: 'POST', body: 'x', headers: { authorization: 'Bearer x' } });
    assert.equal(r2.status, 503);
    assert.equal(r2.headers.get('retry-after'), '1');
    assert.equal(buckets['/api/v2/ohttp'].level(), 1);
    assert.equal(inner.seen.length, 0);
  } finally { await a.close(); await b.close(); }
});

test('importing the module does not start the server', async () => {
  const mod = await import('./server.mjs');
  assert.equal(typeof mod.createHandler, 'function');
});
