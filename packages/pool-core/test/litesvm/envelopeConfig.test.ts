import { describe, expect, it } from 'vitest';
import { launchParams, readConfigParams, vpConfigPropose } from '../../src/chain/admin.js';
import { pdas } from '../../src/chain/ix.js';
import { ERA, startWorld } from './world.js';

describe('pool configuration proposals', () => {
  it.each([
    { name: 'legacy', fixedEnvelopes: false },
    { name: 'fixed envelopes', fixedEnvelopes: true },
  ])('preserves the $name profile in its era', async ({ fixedEnvelopes }) => {
    const world = await startWorld({ claims: true, fixedEnvelopes, operatorBuffers: 0 });
    try {
      const read = async () => readConfigParams((await world.bridge.get(pdas.config(ERA)))!.data);
      const live = await read();
      const propose = (params: bigint[]) => world.must([
        vpConfigPropose(world.operator.publicKey, ERA, params, live.treasuryShare, live.depositFeeBps),
      ], 'vp_config_propose');

      // Setting a new TVL limit remains possible. It must survive all refused proposals.
      const allowed = live.params.slice();
      allowed[15] += 1n;
      await propose(allowed);
      const saved = await read();
      expect(saved.params).toEqual(live.params);
      expect(saved.pending).toEqual(allowed);
      expect(saved.pendingSlot).toBeGreaterThan(0n);

      const refused = async (label: string, params: bigint[]) => {
        await expect(propose(params), label).rejects.toThrow(/Custom\(9102\)/); // ConfigInvariant
        expect(await read(), label).toEqual(saved);
      };
      await refused('switch to the other profile', launchParams({ fixedEnvelopes: !fixedEnvelopes, claims: 1n }));

      if (fixedEnvelopes) {
        // Keep the 100-SOL face plus fee relation intact when changing F, so this checks the fee itself.
        const cheaperFee = live.params.slice();
        cheaperFee[1] -= 1n;
        cheaperFee[2] -= 1n;
        await refused('change the envelope fee', cheaperFee);

        const lowerCap = live.params.slice();
        lowerCap[2] -= 1n;
        await refused('change the note limit', lowerCap);

        const claimsOff = live.params.slice();
        claimsOff[20] = 0n;
        await refused('turn off redemption by link', claimsOff);
      }
    } finally {
      await world.close();
    }
  });
});
