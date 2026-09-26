/**
 * Stand-in for verify/p01-verify.mjs in scripts/bench/probes.test.mts. Exits
 * with STUB_VERIFY_EXITS[<spend>] (a JSON map) or STUB_VERIFY_EXIT (default 1)
 * and, unless it exits 2, writes a report JSON shaped like the real tool's
 * --report-json. Never reads the network.
 *
 * --since-slot <n>: the report carries since_slot { slot, newer, total, passed }
 * as the real tool's does. STUB_VERIFY_GATE=fail makes the gate fail the way it
 * does on a spend older than the run: every probe PASSES and the exit is 1.
 * STUB_VERIFY_GATE=omit leaves the field out (a tool that did not report it).
 */
import { writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const flag = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
const spend = flag('--spend');
const map = process.env.STUB_VERIFY_EXITS ? JSON.parse(process.env.STUB_VERIFY_EXITS) : {};
const exit = Number(map[spend] ?? process.env.STUB_VERIFY_EXIT ?? 1);
const counters = { calls: 40, http429: 1, rpcRateLimited: 0, fetchErrors: 0, backoffMs: 700, maxAttempt: 2 };
const report = process.env.STUB_VERIFY_NO_REPORT ? undefined : flag('--report-json');
const sinceRaw = flag('--since-slot');
const gateMode = process.env.STUB_VERIFY_GATE ?? 'pass';
const sinceSlot =
  sinceRaw === undefined
    ? { since_slot: null }
    : gateMode === 'omit'
      ? {}
      : { since_slot: { slot: Number(sinceRaw), newer: gateMode === 'fail' ? 0 : 1, total: 1, passed: gateMode !== 'fail' } };
console.log(`stub p01-verify on ${spend}`);
if (exit === 2) {
  console.log('error: getTransaction: still rate limited after 7 attempts');
  console.log('  rpc counters: getTransaction calls=7 http429=7 rpcRateLimited=0 fetchErrors=0 backoffMs=88900 maxAttempt=7');
  if (report) {
    writeFileSync(report, JSON.stringify({ spend, kind: null, slot: null, results: [], rpc: { getTransaction: { calls: 7, http429: 7, rpcRateLimited: 0, fetchErrors: 0, backoffMs: 88900, maxAttempt: 7 } }, exit: 2 }));
  }
  process.exit(2);
}
if (sinceRaw !== undefined && gateMode === 'fail') {
  // The real tool: every probe passed, and the gate still fails the run.
  console.log(`  --since-slot ${sinceRaw}: NONE of the 1 spend(s) examined is a v4`);
  if (report) {
    const results = [{ id: 'P1', verdict: 'PASS', class: 'proven', measure: null }, { id: 'P2', verdict: 'PASS', class: 'proven', measure: null }];
    writeFileSync(report, JSON.stringify({ spend, kind: 'unshield_denominated_stark_v4', slot: 1234, results, ...sinceSlot, rpc: { getTransaction: counters }, exit: 1 }));
  }
  process.exit(1);
}
if (report) {
  const results =
    exit === 0
      ? [{ id: 'P1', verdict: 'PASS', class: 'proven', measure: null }]
      : [
          { id: 'P1', verdict: 'PASS', class: 'proven', measure: null },
          { id: 'P2', verdict: 'PASS', class: 'proven', measure: null },
          { id: 'P3', verdict: 'INCONCLUSIVE', class: 'unread', measure: null },
          { id: 'P6', verdict: 'FAIL', class: 'structural', measure: 2 },
          { id: 'P11', verdict: 'FAIL', class: 'open', measure: 1 },
        ];
  writeFileSync(report, JSON.stringify({ spend, kind: 'unshield_denominated_stark_v4', slot: 1234, results, ...sinceSlot, rpc: { getTransaction: counters }, exit }));
}
process.exit(exit);
