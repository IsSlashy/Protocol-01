// Tests for scripts/ci/wasm-wipe-v2.mjs. Run: node --test scripts/ci/wasm-wipe-v2.test.mjs
//
// The checker against planted modules in binaryen's print format: the shape of
// the shipped blob passes, and each way the wipe can vanish (a memset, plain
// wide stores, no wipe, no word wipe, an inlined or duplicated fill_felts)
// must FAIL. Then the checked-in blob, when binaryen's wasm-opt is on PATH.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { CANONICAL, REPO, checkWat } from './wasm-wipe-v2.mjs';

const WIPE_LOOP = `      (loop $label$13
${Array.from({ length: 8 }, (_, k) => `       (i32.store8${k ? ` offset=${k}` : ''}\n        (local.get $0)\n        (i32.const 0)\n       )`).join('\n')}
       (br_if $label$13
        (i32.ne
         (local.tee $0
          (i32.add
           (local.get $0)
           (i32.const 8)
          )
         )
         (local.get $3)
        )
       )
      )`;
const WORD = Array.from({ length: 8 }, (_, k) => `   (i32.store8${k ? ` offset=${k}` : ''}\n    (local.get $2)\n    (i32.const 0)\n   )`).join('\n');

const fill = (name, wipe, word, pad = '') => ` (func ${name} (param $0 i32) (param $1 i32)
  (local.set $4
   (i32.shl
    (select
     (i32.const 4096)
     (local.get $1)
     (i32.ge_u
      (local.get $1)
      (i32.const 4096)
     )
    )
    (i32.const 3)
   )
  )
  (call $87
   (local.get $5)
   (local.get $4)
  )
  (if
   (i64.lt_u
    (local.get $11)
    (i64.const -4294967295)
   )
   (then
    (nop)
   )
  )
${wipe}
${word}
${pad}  (call $250
   (local.get $5)
   (local.get $4)
   (i32.const 1)
  )
 )
`;

const module = (...funcs) => `(module
 (type $0 (func (param i32 i32)))
 (import "./p01_v2_bg.js" "__wbg_getRandomValues_c44a50d8cfdaebeb" (func $fimport$8 (param externref externref)))
 (func $87 (param $0 i32) (param $1 i32)
  (call $fimport$8
   (local.get $0)
   (local.get $1)
  )
 )
${funcs.join('')} (func $250 (param $0 i32) (param $1 i32) (param $2 i32)
  (nop)
 )
)
`;

test('the shape of the shipped blob passes', () => {
  const v = checkWat(module(fill('$61', WIPE_LOOP, WORD)));
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.name, '$61');
  assert.equal(v.zeroStoresInLoop, 8);
  assert.equal(v.zeroStoresOutside, 8);
});

test('a memset in place of the loop fails', () => {
  const memset = `      (memory.fill\n       (local.get $5)\n       (i32.const 0)\n       (local.get $4)\n      )`;
  assert.equal(checkWat(module(fill('$61', memset, WORD))).ok, false);
});

test('a loop of plain wide stores fails', () => {
  const wide = `      (loop $label$13\n       (i64.store\n        (local.get $0)\n        (i64.const 0)\n       )\n       (br_if $label$13\n        (local.get $3)\n       )\n      )`;
  assert.equal(checkWat(module(fill('$61', wide, WORD))).ok, false);
});

test('no wipe of the buffer fails', () => {
  const v = checkWat(module(fill('$61', '', WORD)));
  assert.equal(v.ok, false);
  assert.match(v.problems.join(' '), /no loop that only stores the byte 0/);
});

test('no wipe of the 8-byte word fails', () => {
  const v = checkWat(module(fill('$61', WIPE_LOOP, `   (i64.store\n    (local.get $2)\n    (i64.const 0)\n   )`)));
  assert.equal(v.ok, false);
  assert.match(v.problems.join(' '), /zero byte stores outside the loops/);
});

test('a zero loop that also calls something is not the wipe', () => {
  const busy = WIPE_LOOP.replace('       (br_if', '       (call $87\n        (local.get $0)\n        (local.get $1)\n       )\n       (br_if');
  assert.equal(checkWat(module(fill('$61', busy, WORD))).ok, false);
});

test('two functions with the markers, or fill_felts inlined into a large function, fail', () => {
  assert.equal(checkWat(module(fill('$61', WIPE_LOOP, WORD), fill('$62', WIPE_LOOP, WORD))).ok, false);
  const pad = '  (nop)\n'.repeat(2100);
  const v = checkWat(module(fill('$61', WIPE_LOOP, WORD, pad)));
  assert.equal(v.ok, false);
  assert.match(v.problems.join(' '), /inlined/);
});

test('a function without the getrandom call is not fill_felts', () => {
  const noRng = fill('$61', WIPE_LOOP, WORD).replace('(call $87', '(call $250');
  assert.equal(checkWat(module(noRng)).ok, false);
});

test('the checked-in blob passes (needs wasm-opt on PATH)', (t) => {
  const r = spawnSync('wasm-opt', [resolve(REPO, CANONICAL), '-all', '--print'], {
    encoding: 'utf8',
    maxBuffer: 1 << 30,
  });
  if (r.status !== 0 || !r.stdout) {
    t.skip('wasm-opt is not on PATH');
    return;
  }
  const v = checkWat(r.stdout);
  assert.equal(v.ok, true, JSON.stringify(v));
});
