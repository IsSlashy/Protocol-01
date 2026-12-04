/**
 * Audit 2026-12-04, finding R-10, plan step F2: the Dockerfiles of the envelope relay, the v2 worker and the Tor
 * gateway named their base image by a moving tag, so two builds of one revision could run on different systems.
 * Every FROM line under ops/ now names its image by digest, and the digests read from Docker Hub on 2026-12-04 at
 * 12:05Z are pinned here so a change is a decision with a date. Run: node --test (this folder).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ops = join(dirname(fileURLToPath(import.meta.url)), '..');
const PINNED = {
  'styx-enveloppes-devnet': 'node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a',
  'styx-v2-ticker': 'node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a',
  'styx-tor-gateway': 'ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391',
};

const dockerfiles = () => readdirSync(ops)
  .filter(d => statSync(join(ops, d)).isDirectory())
  .flatMap(d => readdirSync(join(ops, d)).filter(f => /^Dockerfile(\..+)?$/.test(f)).map(f => ({ dir: d, path: join(ops, d, f) })));

test('F2: every FROM line of every Dockerfile under ops/ names its image by sha256 digest', () => {
  const found = dockerfiles();
  assert.ok(found.length >= 3, 'the three Dockerfiles are found');
  for (const { path } of found) {
    const froms = readFileSync(path, 'utf8').split(/\r?\n/).filter(l => /^\s*FROM\s/i.test(l));
    assert.ok(froms.length >= 1, path);
    for (const l of froms) assert.match(l, /^FROM\s+\S+@sha256:[0-9a-f]{64}(\s+AS\s+\S+)?\s*$/i, `${path}: ${l}`);
  }
});

test('F2: the base images are the digests read on 2026-12-04', () => {
  for (const [dir, image] of Object.entries(PINNED)) {
    const froms = readFileSync(join(ops, dir, 'Dockerfile'), 'utf8').split(/\r?\n/).filter(l => /^FROM\s/.test(l));
    assert.deepEqual(froms, [`FROM ${image}`], dir);
  }
});
