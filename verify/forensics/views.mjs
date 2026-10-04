/**
 * Splits a run's records into one view folder per viewpoint (what attackers may
 * read) and a ground-truth folder (the scorer only).
 * scenario: { chain: <records file or 'rpc'>, public: { cfg }, cases: [{ id, receiver, sender, observer }], truth: { owners, cases } }
 * Each case's receiver / sender / observer entry is exactly what that viewpoint holds.
 */
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const VIEWPOINTS = ['receiver', 'sender', 'observer'];

export function split(scenario, scenarioPath, outDir) {
  const chainSrc = scenario.chain === 'rpc' ? null : (isAbsolute(scenario.chain) ? scenario.chain : resolve(dirname(scenarioPath), scenario.chain));
  for (const v of VIEWPOINTS) {
    const d = join(outDir, `${v}-view`);
    mkdirSync(d, { recursive: true });
    if (chainSrc) copyFileSync(chainSrc, join(d, basename(chainSrc)));
    writeFileSync(join(d, 'public.json'), JSON.stringify({ chain: chainSrc ? basename(chainSrc) : 'rpc', cfg: scenario.public.cfg }, null, 1));
    const held = scenario.cases.filter((c) => c[v]).map((c) => ({ case: c.id, ...c[v] }));
    writeFileSync(join(d, 'held.json'), JSON.stringify(held, null, 1));
  }
  const g = join(outDir, 'ground-truth');
  mkdirSync(g, { recursive: true });
  writeFileSync(join(g, 'truth.json'), JSON.stringify(scenario.truth, null, 1));
  return { views: VIEWPOINTS.map((v) => join(outDir, `${v}-view`)), truth: join(g, 'truth.json') };
}
