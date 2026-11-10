/**
 * Test setup only (never shipped, no switch in the core): the flow suites written BEFORE the hold on money just added
 * (finding F12, founder D39 to D45 of 2026-11-10) deposit and pay in one go, on purpose: they test the proof, the
 * relayer, the vault, the restore, the guard's other checks. Under the hold every one of those payments now waits for
 * up to 20 other deposits and up to 7 days, so those suites would test nothing.
 *
 * For the suites NAMED below (and the litesvm suite, which runs the same flows against the real programs), this
 * setup pins the hold open: the count draw is 0, the time draw is 0, and the request rule is the plain one. A payment
 * then waits only until a checkpoint row holds the user's deposit, which is the rule those suites were written for.
 * Everything else in the hold stays real (a deposit sent and not on chain still holds, the row, the view).
 * Part 1b (D49): for the same suites the user's own withdrawal waits for the former fixed count, 19 other wallets, in
 * place of its secret draw: they test the time limit, the re-checks and the exit crowd around that count.
 *
 * The hold itself is tested with the REAL constants: test/hold.test.ts, test/holdWallet.test.ts,
 * test/holdAdversary.test.ts, test/holdOwnExit.test.ts, test/f2Row.test.ts. No suite outside this list is touched: a
 * new suite that pays from fresh money meets the real hold.
 *
 * Debt, stated in reports/run2-hold.md: each suite below should in time ripen its money (20 other deposits, 7 days on
 * the chain's clock) or force the send, and leave this list.
 */
import { expect, vi } from 'vitest';

/** the suites the hold broke on 2026-11-10 (frontier run, logs/run2/hold/g1-unit.log: 108 tests in these 25 files) */
export const LEGACY_FLOW_SUITES = [
  'e2e.test.ts', 'wp10d.wallet.test.ts', 'easy.test.ts', 'restoreAttempts.test.ts', 'restoreAttemptsMore.test.ts', 'handover.test.ts', 'point82.test.ts',
  'wp10f.wallet.test.ts', 'wp10e.test.ts', 'wp10e.exitShift.wallet.test.ts', 'speed2.statusLanding.test.ts', 'frameFlow.test.ts', 'dupNotesMerge.test.ts',
  'dupNotes.test.ts', 'wp10d.offchain.test.ts', 'wordsReceiver.test.ts', 'w1fix.test.ts', 'verify9b.test.ts', 'recoverable.test.ts', 'point84.test.ts',
  'oneTimeCore.test.ts', 'xlockRestore.test.ts', 'vaultIds.test.ts', 'moveAmount.test.ts', 'mirrorFunder.test.ts',
];

const path = (expect.getState().testPath ?? '').replace(/\\/g, '/');
const name = path.slice(path.lastIndexOf('/') + 1);
const legacy = path.includes('/test/litesvm/') || (path.includes('/test/') && LEGACY_FLOW_SUITES.includes(name));

if (legacy) {
  vi.doMock('../src/constants.js', async () => ({
    ...(await vi.importActual<Record<string, unknown>>('../src/constants.js')),
    HOLD_COUNT_MIN: 0,
    HOLD_COUNT_SPREAD: 0,
    HOLD_SPREAD_SECONDS: 1,
    HOLD_AFTER_REQUEST: 'as-any-deposit',
    // D49: the same suites were written for an own withdrawal that waits for the former fixed 19 other wallets; the
    // secret count (1 to 40, test/ownExitDraw.test.ts and test/holdOwnExit.test.ts with the real constants) is pinned
    // at 19 for them, so their crowds of 18, 19 and 25 mean what they meant
    OWN_EXIT_COUNT_MIN: 19,
    OWN_EXIT_COUNT_SPREAD: 0,
    OWN_EXIT_COUNT_MAX: 19,
  }));
}
