/**
 * Stand-in for verify/p01-crowd.mjs in scripts/bench/probes.test.mts. Reads
 * --spends (one signature per line) or --pool, writes a --json shaped like the
 * real tool's, exits STUB_CROWD_EXIT (default 0). Never reads the network.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const flag = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
const exit = Number(process.env.STUB_CROWD_EXIT ?? 0);
const file = flag('--spends');
const sigs = file ? readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [null];
const spends = sigs.map((sig, i) => ({
  sig,
  slot: sig ? 1000 + i : null,
  leaves: 50 + i,
  spent: 10,
  k: 40 + i,
  youngest_age_slots: sig ? 100 * (i + 1) : null,
  youngest_age_s: sig ? 40 * (i + 1) : null,
}));
const out = flag('--json');
if (out) {
  writeFileSync(out, JSON.stringify({
    pool: '6NUS4E5PhQLxnYca6mCVGs3HcwXcgF1qEZtzm392jrBS',
    spends: exit === 2 ? [] : spends,
    truncated: false,
    unread: exit === 2 ? 3 : 0,
    rpc: { getTransaction: { calls: 300, http429: 2, rpcRateLimited: 1, fetchErrors: 0, backoffMs: 2100, maxAttempt: 3 } },
  }));
}
console.log(exit === 2 ? 'UNREAD 3' : `crowd on ${spends.length} spend(s)`);
process.exit(exit);
