import { expect, it } from 'vitest';
import { PoolReplica } from '../src/sync';
import { h } from './fixture';

it('matches independently rebuilt roots and witnesses at every cutoff, including after later appends', () => {
  const replica = new PoolReplica(h);
  const tree = replica.tree(0);
  const leaf = (i: number) => { const b = new Uint8Array(32); b[0] = i + 1; return b; };
  for (let i = 0; i < 34; i++) tree.append(leaf(i));
  const pinned = replica.checkpointView(0, 34);
  const expected = replica.treeAt(0, 34);
  for (let i = 34; i < 39; i++) tree.append(leaf(i));
  expect(pinned.root()).toEqual(expected.root());
  expect(pinned.siblings(33)).toEqual(expected.siblings(33));
  for (let count = 0; count <= 39; count++) {
    const reference = replica.treeAt(0, count);
    const view = replica.checkpointView(0, count);
    expect(view.root()).toEqual(reference.root());
    for (const i of [0, Math.max(0, count - 1), count, 38]) {
      expect(view.siblings(i)).toEqual(reference.siblings(i));
      if (i < count) expect(h.merkleRoot(leaf(i), i, view.siblings(i))).toEqual(reference.root());
    }
    view.root().fill(0xff);
    view.siblings(0)[0].fill(0xff);
    expect(view.root()).toEqual(reference.root());
    expect(view.siblings(0)).toEqual(reference.siblings(0));
  }
  expect(() => replica.checkpointView(0, 40)).toThrow('checkpoint ahead');
});
