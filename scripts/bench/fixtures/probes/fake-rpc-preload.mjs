/**
 * A fake Solana JSON-RPC for the probe tools' tests, loaded with
 * `node --import <this file>` so the tool under test runs unmodified.
 *
 *   P01_FAKE_RPC      path to a scenario JSON (below)
 *   P01_FAKE_RPC_LOG  optional: one JSON line per request is appended here
 *
 * Scenario:
 *   txs              { <signature>: { version: 'legacy' | 0 | 1, result } | null }
 *                    getTransaction answers -32015 when the request's
 *                    maxSupportedTransactionVersion is below the version, as
 *                    devnet does; null answers null.
 *   sigs             { <address>: [ { signature, slot, blockTime, err } ... ] } newest at the top;
 *                    `limit` and `before` are honoured.
 *   programAccounts  the getProgramAccounts answer.
 *   failures         [ { method, times, kind: 'http429' | 'rpc', code?, message? } ]:
 *                    the leading `times` requests of that method fail that way.
 *
 * The URL the tool was given is never read: nothing leaves the process.
 */
import { appendFileSync, readFileSync } from 'node:fs';

const scenario = JSON.parse(readFileSync(process.env.P01_FAKE_RPC, 'utf8'));
const logFile = process.env.P01_FAKE_RPC_LOG ?? null;
const seen = {};

const reply = (id, body) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id, ...body }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

globalThis.fetch = async (_url, init) => {
  const { id, method, params } = JSON.parse(init.body);
  seen[method] = (seen[method] ?? 0) + 1;
  if (logFile) appendFileSync(logFile, `${JSON.stringify({ method, params })}\n`);

  for (const f of scenario.failures ?? []) {
    if (f.method !== method || seen[method] > f.times) continue;
    if (f.kind === 'http429') return new Response('Too Many Requests', { status: 429 });
    return reply(id, { error: { code: f.code ?? -32000, message: f.message ?? 'rate limited' } });
  }

  if (method === 'getTransaction') {
    const t = scenario.txs?.[params[0]];
    if (t === undefined || t === null) return reply(id, { result: null });
    const cap = params[1]?.maxSupportedTransactionVersion;
    if (t.version !== 'legacy' && !(Number.isInteger(cap) && cap >= t.version)) {
      return reply(id, {
        error: {
          code: -32015,
          message:
            `Transaction version (${t.version}) is not supported by the requesting client. Please try the ` +
            `request again with the following configuration parameter: "maxSupportedTransactionVersion": ${t.version}`,
        },
      });
    }
    return reply(id, { result: { ...structuredClone(t.result), version: t.version } });
  }
  if (method === 'getSignaturesForAddress') {
    const all = scenario.sigs?.[params[0]] ?? [];
    const o = params[1] ?? {};
    let start = 0;
    if (o.before) {
      const i = all.findIndex((s) => s.signature === o.before);
      start = i < 0 ? all.length : i + 1;
    }
    return reply(id, { result: all.slice(start, start + (o.limit ?? 1000)) });
  }
  if (method === 'getProgramAccounts') return reply(id, { result: scenario.programAccounts ?? [] });
  return reply(id, { error: { code: -32601, message: `method not found: ${method}` } });
};
