/**
 * WP10f item 3, measured in simulation (test/wp10f.sim.ts; the table comes from scripts/bench/wp10f/measure-exit.mts).
 * Every payee follows the wallet's rule; exits happen at random times. Hits are expected rank-1 hits (ties split);
 * chance is a uniform pick among every exit after the payment. Pins: no regression allowed.
 */
import { describe, expect, it } from 'vitest';
import { exitMeasure } from './wp10f.sim.js';
import { EXIT_CROWD_MIN, EXIT_CROWD_SPREAD, OWN_EXIT_CAP_MAX_SECONDS, OWN_EXIT_CAP_MIN_SECONDS } from '../src/constants.js';

describe('WP10f item 3: the exit crowd (the payer knows when it paid)', () => {
  for (const others of [60, 200]) {
    it(`${others} other users: never the first exit after the payment; uniform among the next ${EXIT_CROWD_SPREAD + 1}; far below the control`, () => {
      const c = exitMeasure(others, 0, 0);
      const m = exitMeasure(others, EXIT_CROWD_MIN, EXIT_CROWD_SPREAD);
      expect(c.e1).toBeGreaterThan(10 * c.blindChance);
      expect(m.e1).toBe(0);
      // the rule-aware time attacker: one in 40 by construction
      expect(m.eBand).toBeLessThanOrEqual(m.trials / 40 + 3 * Math.sqrt(m.trials / 40));
      // never far from a blind pick among every exit after the payment at 60 users (at 200: about 3.8 times, founder item)
      if (others === 60) expect(m.eBand).toBeLessThanOrEqual(m.blindChance + 3 * Math.sqrt(m.blindChance));
      expect(m.e2h).toBeLessThan(c.e2h / 2);
      // 60 others: 4 of 300 exits found fewer than their target of other exits within the 36 h left (they wait on)
      expect(m.neverPct).toBeLessThanOrEqual(others === 60 ? 1.4 : 0);
    });
  }
});

describe('point 84: the time limit after the click, measured (founder item: NOT at chance in a small crowd)', () => {
  // a plain own withdrawal right after the received payment (no start spread); every payee follows the same rule.
  // Measured 2026-10-07: the first exit after the payment in 226 of 300 trials at 60 other users in 48 h (274 with no
  // rule, 0 with the rule and no limit) and 98 of 300 at 200 (243 with no rule): the limit gives back most of what the
  // exit crowd hides when few others withdraw; the screen says so (the notice of point 84)
  for (const [others, pinned] of [[60, 230], [200, 105]] as const) {
    it(`${others} other users: always leaves within the limit plus its discreet slot; the first exit after the payment at most ${pinned} of 300`, () => {
      const plain = { spreadSeconds: 0 };
      const c = exitMeasure(others, 0, 0, 300, plain);
      const m = exitMeasure(others, EXIT_CROWD_MIN, EXIT_CROWD_SPREAD, 300, { ...plain, capSeconds: [OWN_EXIT_CAP_MIN_SECONDS, OWN_EXIT_CAP_MAX_SECONDS] });
      expect(m.neverPct).toBe(0);
      expect(m.waitP90H).toBeLessThanOrEqual((OWN_EXIT_CAP_MAX_SECONDS + 360) / 3_600);
      expect(m.e1).toBeLessThan(c.e1);
      expect(m.e1).toBeLessThanOrEqual(pinned);
    });
  }
});
