/**
 * WP10f item 3, measured in simulation (test/wp10f.sim.ts; the table comes from scripts/bench/wp10f/measure-exit.mts).
 * Every payee follows the wallet's rule; exits happen at random times. Hits are expected rank-1 hits (ties split);
 * chance is a uniform pick among every exit after the payment. Pins: no regression allowed.
 */
import { describe, expect, it } from 'vitest';
import { exitMeasure } from './wp10f.sim.js';
import { EXIT_CROWD_MIN, EXIT_CROWD_SPREAD } from '../src/constants.js';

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
