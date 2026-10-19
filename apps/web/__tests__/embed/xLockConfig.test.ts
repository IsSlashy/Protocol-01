import { describe, expect, it } from 'vitest';
import { INTEGRATORS, integratorProblem } from '@/lib/embed/integratorList.mjs';

/** verify10-2026-10-18 (V32): an integrator's xLock flag is a boolean or absent; anything else is a config problem */
describe('the xLock flag of an integrator entry', () => {
  it('true, false or absent pass; any other value is refused', () => {
    const base = INTEGRATORS.find((i) => i.id === 'loofta')!;
    const { xLock: _drop, ...noFlag } = base as typeof base & { xLock?: boolean };
    expect(integratorProblem({ ...base, xLock: true })).toBeNull();
    expect(integratorProblem({ ...base, xLock: false })).toBeNull();
    expect(integratorProblem(noFlag)).toBeNull();
    for (const bad of ['yes', 1, 'true', null, {}]) expect(integratorProblem({ ...base, xLock: bad as never })).toBe('xLock');
  });
});
