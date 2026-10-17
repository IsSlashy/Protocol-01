/**
 * Serves the Styx SDK v2 demo partner (a neutral shop) on its own origin: a pay page (payLink) and its claim page /r
 * (claimLink), the way an integrator would.
 *
 *   node examples/styx-sdk-demo/serve.cjs --port 3320 --styx http://127.0.0.1:3317
 *
 * The Styx build it points at must list this origin as its test partner:
 * NEXT_PUBLIC_STYX_EMBED_TEST_ORIGINS=http://localhost:3320 (loopback origins only; integrator id "test").
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const PORT = Number(arg('port', '3320'));
const STYX = String(arg('styx', 'http://127.0.0.1:3317')).replace(/\/$/, '');
if (!/^https?:\/\/[^/]+$/.test(STYX)) throw new Error('--styx must be an origin, like http://127.0.0.1:3317');

const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8').split('__STYX_BASE__').join(STYX);
const pages = { '/': read('index.html'), '/r': read('claim.html') };
http
  .createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (pages[p]) {
      // the claim page carries a bearer secret in its fragment: no referrer leaves it, nothing caches it
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      res.end(pages[p]);
    } else {
      res.writeHead(404);
      res.end();
    }
  })
  .listen(PORT, 'localhost', () => console.log(`demo partner on http://localhost:${PORT}/ and /r (Styx at ${STYX})`));
