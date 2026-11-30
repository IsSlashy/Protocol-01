// Tests for the envelope pin of scripts/ci/wasm-repro-v2.mjs. Run: node --test scripts/ci/wasm-repro-v2.test.mjs
//
// No Rust toolchain needed. The shipped envelope copy must pass its pin, and each planted change (one byte of the
// blob, the glue, a twin of other bytes, a missing file) must FAIL, so a comparator that passes everything goes red.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { ENVELOPE, REPO, checkEnvelope, compareEnvelope, twinText } from './wasm-repro-v2.mjs';

const shipped = {
  wasm: readFileSync(resolve(REPO, ENVELOPE.wasm)),
  glue: readFileSync(resolve(REPO, ENVELOPE.glue)),
  twinTextValue: readFileSync(resolve(REPO, ENVELOPE.twin), 'utf8'),
};

test('the shipped envelope copy is the pinned A6 blob, with its glue and its twin', () => {
  const r = checkEnvelope();
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(shipped.wasm.length, 426_602);
});

test('one byte of the blob changed: FAIL, even with a twin that matches it', () => {
  const wasm = Buffer.from(shipped.wasm);
  wasm[wasm.length - 1] ^= 1;
  const r = compareEnvelope({ ...shipped, wasm, twinTextValue: twinText(wasm) });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /not the pinned 4a6ef588/);
});

test('a twin that decodes to other bytes: FAIL', () => {
  const other = Buffer.from(shipped.wasm);
  other[100] ^= 1;
  const r = compareEnvelope({ ...shipped, twinTextValue: twinText(other) });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /twin .* decodes to sha256/);
});

test('a changed glue: FAIL', () => {
  const r = compareEnvelope({ ...shipped, glue: Buffer.concat([shipped.glue, Buffer.from('\n')]) });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /not the pinned glue/);
});

test('missing files: FAIL', () => {
  const r = compareEnvelope({ wasm: null, glue: null, twinTextValue: null });
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 3);
});
