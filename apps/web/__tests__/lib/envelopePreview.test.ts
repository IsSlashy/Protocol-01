import { expect, it } from 'vitest';
import { openSample, sampleAddress, sealSample } from '../../app/dev/enveloppes/sample';
import { ENVELOPE_DENOMINATIONS_SOL } from '../../lib/privacy/envelopeDenominations';

it('delivers all sample face values with the same link length and opens only for the recipient', () => {
  const recipient = crypto.getRandomValues(new Uint8Array(32));
  const other = crypto.getRandomValues(new Uint8Array(32));
  const address = sampleAddress(recipient);
  const links = ENVELOPE_DENOMINATIONS_SOL.map(amount => {
    const fragment = sealSample(address, amount);
    expect(openSample(recipient, fragment)).toBe(amount);
    return fragment;
  });
  expect(new Set(links.map(fragment => fragment.length)).size).toBe(1);
  expect(() => openSample(other, links[0])).toThrow();
  expect(() => sealSample(address, 19)).toThrow();
  expect(() => sealSample(address.replace('styx-test:', 'p01pq:'), 1)).toThrow();
});
