import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { SignJWT, createLocalJWKSet, createRemoteJWKSet, errors, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import {
  AUDIENCE, ISSUER, OWNER_ID, PROJECT_ID, SUBJECT,
  authFrom, bucketsFrom, createAuth, createBucket, createHandler, createPowFront, joseHeader, powFrom, screenFor, staticTokenFrom, waitReady, wire,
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

// ---------------------------------------------------------------------------------------------------------------
// Audit 2026-12-04, plan step A4 (R-5): only a check that makes jose fetch the key set spends the verify bucket.
const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');

async function oidcRemote(options = {}) {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  let hits = 0;
  const server = createServer((req, res) => { hits++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ keys: [jwk] })); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const keys = createRemoteJWKSet(new URL(`http://127.0.0.1:${server.address().port}/jwks`), options);
  const sign = async (claims = {}) => 'Bearer ' + await new SignJWT({ project_id: PROJECT_ID, owner_id: OWNER_ID, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuedAt().setIssuer(ISSUER).setAudience(AUDIENCE).setSubject(SUBJECT)
    .setExpirationTime('1h').sign(privateKey);
  return { keys, sign, hits: () => hits, close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }) };
}

test('R-5: joseHeader takes only three base64url parts with a JSON header, alg RS256 and a string kid when present', () => {
  assert.deepEqual(joseHeader(b64({ alg: 'RS256', kid: 'k1' }) + '.e30.c2ln'), { alg: 'RS256', kid: 'k1' });
  assert.deepEqual(joseHeader(b64({ alg: 'RS256' }) + '.e30.c2ln'), { alg: 'RS256' });
  for (const v of [
    'junk', 'a.b', 'a.b.c.d', b64({ alg: 'RS256' }) + '.e30.', b64({ alg: 'RS256' }) + '.e3=0.c2ln', b64({ alg: 'HS256', kid: 'k1' }) + '.e30.c2ln',
    b64({ alg: 'none' }) + '.e30.c2ln', Buffer.from('not json').toString('base64url') + '.e30.c2ln', b64([1]) + '.e30.c2ln', b64(null) + '.e30.c2ln',
    b64({ alg: 'RS256', kid: 7 }) + '.e30.c2ln', b64({ alg: 'RS256', kid: 'k1' }) + '.e30', b64({ alg: 'RS256', kid: 'k1' }) + '.e30.c2ln.c2ln',
  ]) assert.equal(joseHeader(v), null, v);
});

test('R-5: screenFor says fetch until the key set is loaded, local for a held kid or during the cool-down, fetch for a stale set', async () => {
  const o = await oidcRemote();
  const stale = await oidcRemote({ cacheMaxAge: 0 });
  const noCool = await oidcRemote({ cooldownDuration: 0 });
  try {
    const s = screenFor(o.keys);
    const k1 = (await o.sign()).slice(7);
    const k9 = b64({ alg: 'RS256', kid: 'k9' }) + '.e30.c2ln';
    assert.equal(s('junk'), 'refuse');
    assert.equal(s(k1), 'fetch');
    await o.keys.reload();
    assert.equal(s(k1), 'local');
    assert.equal(s(b64({ alg: 'RS256' }) + '.e30.c2ln'), 'local');
    assert.equal(s(k9), 'local');
    await stale.keys.reload();
    assert.equal(screenFor(stale.keys)(k1), 'fetch');
    await noCool.keys.reload();
    assert.equal(screenFor(noCool.keys)(k1), 'local');
    assert.equal(screenFor(noCool.keys)(k9), 'fetch');
    assert.equal(screenFor(null)(k1), 'fetch');
    assert.equal(screenFor(createLocalJWKSet({ keys: [] }))(k1), 'fetch');
  } finally { await o.close(); await stale.close(); await noCool.close(); }
});

test('R-5: throwaway and forged headers never touch the verify bucket; a new real token passes with the bucket empty', async () => {
  const o = await oidcRemote();
  const forger = await oidc();
  try {
    const buckets = bucketsFrom({ STYX_RELAY_VERIFY_BURST: '2' }, () => 0);
    const auth = authFrom({ keys: o.keys, buckets });
    for (let i = 0; i < 200; i++) assert.equal(await auth.verdict('Bearer junk' + i), 'refused');
    assert.equal(await auth.verdict('Bearer ' + b64({ alg: 'HS256', kid: 'k1' }) + '.e30.c2ln'), 'refused');
    assert.equal(buckets.verify.level(), 2);
    assert.equal(auth.stats.verified, 0);
    assert.equal(auth.stats.refusedShape, 201);
    assert.equal(o.hits(), 0);
    // the first real token makes jose load the key set: that one check spends a token
    assert.equal(await auth.verdict(await o.sign()), 'ok');
    assert.equal(buckets.verify.level(), 1);
    assert.equal(o.hits(), 1);
    // well-formed tokens under the held kid, signed by another key: checked locally, refused, no bucket
    for (let i = 0; i < 50; i++) assert.equal(await auth.verdict(await forger.sign({ n: i })), 'refused');
    // an unknown kid during jose's cool-down: no fetch, answered retryable, no bucket
    assert.equal(await auth.verdict('Bearer ' + b64({ alg: 'RS256', kid: 'k9' }) + '.' + b64({ sub: SUBJECT }) + '.c2ln'), 'unavailable');
    assert.equal(buckets.verify.level(), 1);
    assert.equal(o.hits(), 1);
    // the bucket emptied by any means: a new token from the site still passes (before the fix: 'throttled')
    while (buckets.verify.take());
    assert.equal(await auth.verdict(await o.sign({ rotated: true })), 'ok');
    assert.equal(auth.stats.throttled, 0);
  } finally { await o.close(); }
});

// ---------------------------------------------------------------------------------------------------------------
// Audit 2026-12-04, plan step A4 (R-4): the proof of work is checked before the ohttp bucket; the challenge is cached.
// The vector comes from the worker's own gate (packages/pool-core/envelope-runtime/src/pow.ts, createPowGate and
// solvePow, 2026-12-04): secret 0x01..0x20, bucket 14700000, body "styx-envelope-wrapper-vector", 12 bits.
const SECRET = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const BUCKET = 14_700_000;
const AT = BUCKET * 120_000 + 5_000;
const VECTOR = { header: '14700000.00000000000039bb', digest: '00099800f80431141b85471c6223c1357c0645336fe8f75ebfeb1e80b9ba6e9f', body: Buffer.from('styx-envelope-wrapper-vector') };
const CHALLENGE = { bucket: String(BUCKET), challenge: 'c44c9e67790f7d0b68fbf41c4453cdf580f67ba821d771dba14ac7829740156f', bits: 12, bucketMs: 120_000 };

function powInner(challenge = CHALLENGE) {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body });
    if (url.endsWith('/api/v2/pow')) return new Response(JSON.stringify(challenge), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(new Uint8Array(32), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  };
  return { seen, fetchImpl, gets: () => seen.filter(s => s.url.endsWith('/api/v2/pow')).length, posts: () => seen.filter(s => s.method === 'POST').length };
}

/** another solution for the same challenge and body, by search (the vector above pins the formula independently) */
function solve(body, bits, from = 0x4000) {
  const key = createHmac('sha256', SECRET).update('styx-pow-v1:' + BUCKET).digest();
  const bodyHash = createHash('sha256').update(body).digest();
  for (let i = from; ; i++) {
    const nonce = Buffer.alloc(8);
    nonce.writeUInt32BE(i, 4);
    const d = createHash('sha256').update(key).update(bodyHash).update(nonce).digest();
    if (d[0] === 0 && d[1] >> 4 === 0 && (bits <= 12 || d[1] === 0)) return `${BUCKET}.${nonce.toString('hex')}`;
  }
}

test('R-4: the front checks the worker vector exactly as the worker does: accepted at 12 bits, weak at 13, once only', async () => {
  let t = AT;
  const inner = powInner();
  const pow = createPowFront({ secret: SECRET, baseBits: 12, inner: 'http://inner', fetchImpl: inner.fetchImpl, now: () => t });
  assert.equal(createHmac('sha256', SECRET).update('styx-pow-v1:' + BUCKET).digest('hex'), CHALLENGE.challenge);
  const key = Buffer.from(CHALLENGE.challenge, 'hex');
  const d = createHash('sha256').update(key).update(createHash('sha256').update(VECTOR.body).digest()).update(Buffer.from('00000000000039bb', 'hex')).digest('hex');
  assert.equal(d, VECTOR.digest);
  assert.equal(pow.check(VECTOR.header, VECTOR.body, 13).why, 'pow-weak');
  assert.equal(pow.check(VECTOR.header, Buffer.from('another body'), 12).why, 'pow-weak');
  const v = pow.check(VECTOR.header, VECTOR.body, 12);
  assert.equal(v.why, null);
  // not recorded until commit: a request that met an empty bucket can send the same solution again
  assert.equal(pow.check(VECTOR.header, VECTOR.body, 12).why, null);
  v.commit();
  assert.equal(pow.check(VECTOR.header, VECTOR.body, 12).why, 'pow-reused');
  for (const [h, why] of [[undefined, 'pow-missing'], ['', 'pow-missing'], ['sol', 'pow-malformed'], ['14700000.00000000000039BB', 'pow-malformed'], ['14700000.39bb', 'pow-malformed'], [['a', 'b'], 'pow-missing']]) {
    assert.equal(pow.check(h, VECTOR.body, 12).why, why, String(h));
  }
  t = AT + 120_000; // the next bucket: the previous one is still accepted (a fresh solution), two back is stale
  const other = solve(VECTOR.body, 12);
  assert.equal(pow.check(other, VECTOR.body, 12).why, null);
  t = AT + 240_000;
  assert.equal(pow.check(other, VECTOR.body, 12).why, 'pow-stale');
  assert.equal(pow.check(String(BUCKET + 3) + '.00000000000039bb', VECTOR.body, 12).why, 'pow-stale');
  assert.equal(inner.seen.length, 0);
});

test('R-4: POSTs without valid work get the worker 428 answer and never take the ohttp bucket nor reach the worker', async () => {
  const t = AT;
  const inner = powInner();
  const buckets = bucketsFrom({ STYX_RELAY_OHTTP_BURST: '1', STYX_RELAY_POW_BURST: '1' }, () => 0);
  const pow = createPowFront({ secret: SECRET, baseBits: 12, inner: 'http://inner', fetchImpl: inner.fetchImpl, now: () => t });
  const auth = createAuth({ keys: null, staticToken: TOKEN });
  const s = await serve(createHandler({ auth, buckets, active: true, inner: 'http://inner', fetchImpl: inner.fetchImpl, pow }));
  const authorization = 'Bearer ' + TOKEN;
  const post = (h, body = VECTOR.body) => fetch(s.base + '/api/v2/ohttp', { method: 'POST', body, headers: { authorization, ...(h ? { 'x-styx-pow': h } : {}) } });
  try {
    for (let i = 0; i < 30; i++) {
      const r = await post(i % 3 === 0 ? undefined : i % 3 === 1 ? 'sol' : solve(Buffer.from('other'), 12).replace(/.$/, c => (c === '0' ? '1' : '0')));
      assert.equal(r.status, 428);
      assert.equal(r.headers.get('content-type'), 'application/json');
      const j = await r.json();
      assert.ok(['pow-missing', 'pow-malformed', 'pow-weak'].includes(j.error), j.error);
      assert.deepEqual({ bucket: j.bucket, challenge: j.challenge, bits: j.bits, bucketMs: j.bucketMs }, CHALLENGE);
    }
    assert.equal(buckets['/api/v2/ohttp'].level(), 1);
    assert.equal(inner.posts(), 0);
    // the worker vector passes, takes the one token and is forwarded with its header
    const ok = await post(VECTOR.header);
    assert.equal(ok.status, 200);
    assert.equal(inner.posts(), 1);
    assert.equal(inner.seen.find(x => x.method === 'POST').headers['x-styx-pow'], VECTOR.header);
    assert.ok(buckets['/api/v2/ohttp'].level() < 1);
    // replayed: refused as reused before the bucket (428, not 429), the worker never sees it
    const again = await post(VECTOR.header);
    assert.equal(again.status, 428);
    assert.equal((await again.json()).error, 'pow-reused');
    // a fresh solution with the bucket empty: 429, and it was not recorded, so it passes once the bucket refills
    const fresh = solve(VECTOR.body, 12);
    assert.equal((await post(fresh)).status, 429);
    assert.equal(inner.posts(), 1);
  } finally { await s.close(); }
});

test('R-4: a fresh solution refused for an empty bucket passes after the refill; the bits follow the worker', async () => {
  let b = 0;
  const inner = powInner({ ...CHALLENGE, bits: 13 });
  const buckets = bucketsFrom({ STYX_RELAY_OHTTP_BURST: '1', STYX_RELAY_OHTTP_PER_MINUTE: '60' }, () => b);
  const pow = createPowFront({ secret: SECRET, baseBits: 12, inner: 'http://inner', fetchImpl: inner.fetchImpl, now: () => AT });
  const auth = createAuth({ keys: null, staticToken: TOKEN });
  const s = await serve(createHandler({ auth, buckets, active: true, inner: 'http://inner', fetchImpl: inner.fetchImpl, pow }));
  const post = h => fetch(s.base + '/api/v2/ohttp', { method: 'POST', body: VECTOR.body, headers: { authorization: 'Bearer ' + TOKEN, 'x-styx-pow': h } });
  try {
    // the worker asks 13 bits: the 12-bit vector is weak here too
    const weak = await post(VECTOR.header);
    assert.equal(weak.status, 428);
    assert.equal((await weak.json()).error, 'pow-weak');
    const s13a = solve(VECTOR.body, 16, 0x10);
    const s13b = solve(VECTOR.body, 16, Number.parseInt(s13a.split('.')[1], 16) + 1);
    assert.equal((await post(s13a)).status, 200);
    assert.equal((await post(s13b)).status, 429);
    b = 1_000;
    assert.equal((await post(s13b)).status, 200);
    assert.equal(inner.posts(), 2);
  } finally { await s.close(); }
});

test('R-4: the challenge is answered from a 2 s cache; only a miss reaches the worker and takes the pow bucket', async () => {
  let t = AT;
  const inner = powInner();
  const buckets = bucketsFrom({ STYX_RELAY_POW_BURST: '1', STYX_RELAY_POW_PER_MINUTE: '1' }, () => 0);
  const pow = createPowFront({ secret: SECRET, baseBits: 12, inner: 'http://inner', fetchImpl: inner.fetchImpl, now: () => t });
  const auth = createAuth({ keys: null, staticToken: TOKEN });
  const s = await serve(createHandler({ auth, buckets, active: true, inner: 'http://inner', fetchImpl: inner.fetchImpl, pow }));
  const get = () => fetch(s.base + '/api/v2/pow', { headers: { authorization: 'Bearer ' + TOKEN } });
  try {
    const all = await Promise.all(Array.from({ length: 40 }, get));
    for (const r of all) {
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await r.json(), CHALLENGE);
    }
    assert.equal(inner.gets(), 1);
    t += 1_999;
    assert.equal((await get()).status, 200);
    assert.equal(inner.gets(), 1);
    // past the cache, the next miss needs a pow bucket token: the bucket (burst 1, no refill here) is spent
    t += 1;
    assert.equal((await get()).status, 429);
    assert.equal(inner.gets(), 1);
  } finally { await s.close(); }
});

test('R-4: a worker that never answered its challenge: the 428 carries the reason only, the GET answers 502', async () => {
  const down = async () => { throw new Error('down'); };
  const pow = createPowFront({ secret: SECRET, inner: 'http://inner', fetchImpl: down, now: () => AT });
  assert.deepEqual(JSON.parse(await pow.refusal('pow-missing')), { error: 'pow-missing' });
  assert.equal(await pow.challenge(null), null);
  assert.equal(await pow.bits(), 16);
  const auth = createAuth({ keys: null, staticToken: TOKEN });
  const s = await serve(createHandler({ auth, buckets: bucketsFrom({}), active: true, inner: 'http://inner', fetchImpl: down, pow }));
  try {
    assert.equal((await fetch(s.base + '/api/v2/pow', { headers: { authorization: 'Bearer ' + TOKEN } })).status, 502);
    const r = await fetch(s.base + '/api/v2/ohttp', { method: 'POST', body: 'x', headers: { authorization: 'Bearer ' + TOKEN } });
    assert.equal(r.status, 428);
    assert.deepEqual(await r.json(), { error: 'pow-missing' });
  } finally { await s.close(); }
});

test('R-4: powFrom reads the worker settings: no secret, no front; a short or non-hex secret, no front; base bits', async () => {
  assert.equal(powFrom({}), null);
  assert.equal(powFrom({ P01_V2_POW_SECRET: 'ab'.repeat(31) }), null);
  assert.equal(powFrom({ P01_V2_POW_SECRET: 'zz'.repeat(32) }), null);
  const inner = powInner({ ...CHALLENGE, bits: 1 });
  const hex = Buffer.from(SECRET).toString('hex');
  const p = powFrom({ P01_V2_POW_SECRET: ' ' + hex.toUpperCase() + ' ' }, { inner: 'http://inner', fetchImpl: inner.fetchImpl, now: () => AT });
  assert.equal(await p.bits(), 16);
  assert.equal(p.check(VECTOR.header, VECTOR.body, 12).why, null);
  const q = powFrom({ P01_V2_POW_SECRET: hex, P01_V2_POW_BASE_BITS: '12' }, { inner: 'http://inner', fetchImpl: inner.fetchImpl, now: () => AT });
  assert.equal(await q.bits(), 12);
  assert.throws(() => powFrom({ P01_V2_POW_SECRET: hex, P01_V2_POW_BASE_BITS: '0' }), /positive whole/);
  assert.throws(() => createPowFront({ secret: SECRET.slice(1) }), /32 bytes/);
});

test('A4: main wiring: junk headers never touch the verify bucket and a POST without work never takes the ohttp bucket', async () => {
  const o = await oidcRemote();
  const inner = powInner();
  const env = { P01_V2_POW_SECRET: Buffer.from(SECRET).toString('hex'), P01_V2_POW_BASE_BITS: '12', STYX_RELAY_VERIFY_BURST: '1', STYX_RELAY_OHTTP_BURST: '1' };
  const w = wire(env, { keys: o.keys, inner: 'http://inner', active: true, fetchImpl: inner.fetchImpl, now: () => AT });
  const s = await serve(w.handler);
  try {
    for (let i = 0; i < 20; i++) assert.equal((await fetch(s.base + '/api/v2/ohttp', { method: 'POST', body: 'x', headers: { authorization: 'Bearer junk' + i } })).status, 403);
    assert.equal(w.buckets.verify.level(), 1);
    const token = await o.sign();
    assert.equal((await fetch(s.base + '/api/v2/ohttp', { method: 'POST', body: 'x', headers: { authorization: token } })).status, 428);
    assert.equal(w.buckets['/api/v2/ohttp'].level(), 1);
    assert.equal((await fetch(s.base + '/api/v2/ohttp', { method: 'POST', body: VECTOR.body, headers: { authorization: token, 'x-styx-pow': VECTOR.header } })).status, 200);
    assert.equal(inner.posts(), 1);
    assert.ok(w.pow);
    assert.equal(wire({}, { keys: o.keys, inner: 'http://inner', active: true }).pow, null);
  } finally { await s.close(); await o.close(); }
});
