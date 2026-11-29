import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../../../', import.meta.url));
function budget(...args) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/bench/ops/launch-budget.mts', ...args], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  return result;
}

const profile = ['--profile', 'envelopes-v61'];
// Illustrative operator settings. The production worker's default stop-loss is tested separately.
const settings = [...profile, '--check', '--deployment-fees', '1000000', '--stop-loss', '20000000'];
const launchAndCrank = ['--launch-funds', '8591534000', '--crank-funds', '50000000'];

test('historical defaults and overrides remain available', () => {
  const defaults = budget();
  assert.equal(defaults.status, 0);
  assert.match(defaults.stdout, /locked at launch \| \| 7,506,256,560 \| 7\.5063/);
  assert.match(budget('--float', '0').stdout, /locked at launch \| \| 7,406,256,560/);
});

test('zero external capital reports the entire shortfall and fails the funding check', () => {
  const dryRun = budget(...profile);
  assert.equal(dryRun.status, 0);
  assert.match(dryRun.stdout, /^Relais \| 15021887920 \| 0 \| 15021887920$/m);
  const check = budget(...settings);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /975360 lamports de loyer/);
  assert.match(check.stdout, /^Lancement \| 8591534000 \| 0 \| 8591534000$/m);
  assert.match(check.stdout, /Besoin par flux 46680160/);
  assert.match(check.stdout, /immobilise 21457920 lamports supplémentaires/);
  assert.match(check.stdout, /^Relais \| 68138080 \| 0 \| 68138080$/m);
  assert.match(check.stdout, /^Crank \| 50000000 \| 0 \| 50000000$/m);
  assert.match(check.stdout, /avant toute affectation \| 8709672080/);
});

test('a settled 1 SOL top-up at 1% creates only 10,000,000 available lamports', () => {
  const check = budget(...settings, ...launchAndCrank, '--fee-reserve-available', '10000000', '--fee-reserve-target', '68138080');
  assert.equal(check.status, 1);
  assert.match(check.stdout, /réserve au fonctionnement \| 58138080/);
  assert.match(check.stdout, /avant toute affectation \| 68138080/);
});

test('unassigned reserve cannot pay a transaction or cover launch costs', () => {
  const unassigned = budget(...settings, ...launchAndCrank, '--reserve-funds', '68138080');
  assert.equal(unassigned.status, 1);
  assert.match(unassigned.stdout, /réserve au fonctionnement \| 0$/m);
  assert.match(unassigned.stdout, /avant toute affectation \| 68138080/);
  const noLaunch = budget(...settings, '--reserve-funds', '9999999999');
  assert.equal(noLaunch.status, 1);
  assert.match(noLaunch.stdout, /réserve au fonctionnement \| 8591534000/);
});

test('the on-chain fee reserve can cover only its relayer and never over its immutable target', () => {
  const capped = budget(...settings, '--launch-funds', '8591534000', '--fee-reserve-available', '500000000', '--fee-reserve-target', '68138080');
  assert.equal(capped.status, 1);
  assert.match(capped.stdout, /versement possible 68138080/);
  assert.match(capped.stdout, /réserve au fonctionnement \| 50000000/);
});

test('the check passes only with fees budgeted and all three payers funded', () => {
  const short = budget(...settings, ...launchAndCrank, '--relayer-funds', '68138079');
  assert.equal(short.status, 1);
  assert.match(short.stdout, /avant toute affectation \| 1$/m);
  const enough = budget(...settings, ...launchAndCrank, '--relayer-funds', '68138080');
  assert.equal(enough.status, 0);
  assert.match(enough.stdout, /avant toute affectation \| 0$/m);
  const feesUnknown = budget(...profile, '--check', ...launchAndCrank, '--relayer-funds', '15021887920');
  assert.equal(feesUnknown.status, 1);
  assert.match(feesUnknown.stdout, /provision positive/);
});
