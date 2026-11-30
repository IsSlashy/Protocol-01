#!/usr/bin/env node
/**
 * wasm-wipe-v2.mjs: checks, in the shipped v2 client blob itself, that the OS
 * source wipes its byte buffer before freeing it (v2/wasm/src/lib.rs,
 * `fill_felts_through` and `wipe`; run2 lane prover-d21, 2026-11-09).
 *
 *   node scripts/ci/wasm-wipe-v2.mjs [blob]
 *       blob defaults to packages/pool-core/wasm/p01_v2_bg.wasm
 *
 * Exit 0 = PASS, 1 = FAIL, 2 = usage or tool error. Needs binaryen's wasm-opt
 * on PATH (the recipe's version_117, scripts/ci/wasm-repro-v2.mjs) to print
 * the blob as text; nothing else.
 *
 * Why: `wipe` clears the buffer with volatile byte writes, which the optimizer
 * must keep. Plain stores to a buffer freed right after are dead stores it may
 * delete, or turn into a memset it then deletes. No test of the native build
 * tells the two apart (mutant W03 of the lane's report: the native test build
 * kept the plain stores), and the repro check only compares builds with each
 * other, so this check reads the shipped bytes.
 *
 * What it checks on the printed blob:
 *   - exactly one function holds the felts-per-call clamp min(len, 4096)
 *     (a select of i32.const 4096), the rejection compare against p
 *     (i64.const -4294967295, p = 2^64 - 2^32 + 1 read as a signed i64) and a
 *     direct call into getrandom (a function that reaches the
 *     __wbg_getRandomValues or __wbg_randomFillSync import): the inlined
 *     OsCsprng::fill_felts, a function of a few hundred lines (FAIL when it is
 *     over MAX_LINES: inlined into the prover, where the loop test below
 *     would be too weak to trust);
 *   - in it, a loop that stores the byte 0 (i32.store8 of i32.const 0) and
 *     stores nothing else and calls nothing: the volatile wipe of the buffer
 *     (a memset or memory.fill would not keep its zeros through a free);
 *   - at least 8 more zero byte stores outside every loop: the 8-byte word;
 *   - a call after that loop, in program order (the free of the buffer).
 * The blob of 71c59f0c (7ae6dbd5..., before the wipe) FAILs it: its
 * fill_felts has no zero byte store.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const CANONICAL = 'packages/pool-core/wasm/p01_v2_bg.wasm';
/** fill_felts printed: 379 lines in the blob 4a6ef588 (2026-11-28; 353 in fdaf3076 of 2026-11-09); the prover's function is about 70,000. */
export const MAX_LINES = 2000;

/** S-expression tree of one balanced expression of `text` from `start`: a node is [head, ...children]. */
export function parseSexpr(text, start = 0) {
  const tok = /\s+|;;[^\n]*|\(|\)|"(?:[^"\\]|\\.)*"|[^\s()";]+/gy;
  tok.lastIndex = start;
  const stack = [];
  let root = null;
  let m;
  while ((m = tok.exec(text)) !== null) {
    const t = m[0];
    if (/^\s/.test(t) || t.startsWith(';;')) continue;
    if (t === '(') {
      const node = [];
      if (stack.length) stack[stack.length - 1].push(node);
      stack.push(node);
    } else if (t === ')') {
      const node = stack.pop();
      if (!node) throw new Error('unbalanced )');
      if (stack.length === 0) {
        root = node;
        break;
      }
    } else if (stack.length) stack[stack.length - 1].push(t);
  }
  if (!root) throw new Error('no balanced expression');
  return root;
}

/** The top-level functions of a binaryen --print module: [{ name, text }]. */
export function functionsOf(wat) {
  const out = [];
  const starts = [...wat.matchAll(/^ \(func (\$[^\s()]+)/gm)];
  for (let k = 0; k < starts.length; k++) {
    const a = starts[k].index + 1;
    const b = k + 1 < starts.length ? starts[k + 1].index : wat.length;
    out.push({ name: starts[k][1], text: wat.slice(a, b) });
  }
  return out;
}

/** The functions that reach the getrandom imports through calls (the imports included), and every function's callees. */
export function rngReaching(wat, funcs) {
  const imports = [...wat.matchAll(/\(import "[^"]+" "([^"]+)" \(func (\$[^\s()]+)/g)];
  const reach = new Set(imports.filter((m) => /^__wbg_(getRandomValues|randomFillSync)_/.test(m[1])).map((m) => m[2]));
  const callees = new Map(funcs.map((f) => [f.name, [...f.text.matchAll(/\(call (\$[^\s()]+)/g)].map((a) => a[1])]));
  for (let changed = reach.size > 0; changed; ) {
    changed = false;
    for (const [f, cs] of callees) {
      if (!reach.has(f) && cs.some((c) => reach.has(c))) {
        reach.add(f);
        changed = true;
      }
    }
  }
  return { reach, callees };
}

const isNode = (n) => Array.isArray(n);
const head = (n) => (isNode(n) ? n[0] : null);
const isZero = (n) => isNode(n) && n.length === 2 && n[0] === 'i32.const' && n[1] === '0';
const isStore = (n) => isNode(n) && /^(i32|i64|f32|f64|v128)\.store/.test(n[0]);
const isZeroStore8 = (n) => isNode(n) && n[0] === 'i32.store8' && isZero(n[n.length - 1]);
const isCall = (n) => isNode(n) && /^(call|call_indirect|call_ref|return_call)/.test(n[0]);

/** Pre-order walk with the loop nesting depth: visit(node, depth, order). */
function walk(node, visit, depth = 0, counter = { k: 0 }) {
  if (!isNode(node)) return;
  visit(node, depth, counter.k++);
  const d = head(node) === 'loop' ? depth + 1 : depth;
  for (const c of node.slice(1)) walk(c, visit, d, counter);
}

/** The verdict on fill_felts' body (an S-expression tree). */
export function checkFillFelts(tree) {
  const problems = [];
  const loops = [];
  walk(tree, (n, _d, order) => {
    if (head(n) === 'loop') loops.push({ node: n, order });
  });
  let wipeLoop = null;
  for (const l of loops) {
    let zero = 0;
    let other = 0;
    walk(l.node, (n) => {
      if (isZeroStore8(n)) zero++;
      else if (isStore(n) || isCall(n) || head(n) === 'memory.fill' || head(n) === 'memory.copy') other++;
    });
    if (zero > 0 && other === 0 && (!wipeLoop || zero > wipeLoop.zero)) wipeLoop = { ...l, zero };
  }
  if (!wipeLoop) problems.push('no loop that only stores the byte 0: the buffer wipe is gone (or became a memset)');
  let outside = 0;
  let callAfter = false;
  walk(tree, (n, depth, order) => {
    if (depth === 0 && isZeroStore8(n)) outside++;
    if (wipeLoop && isCall(n) && order > wipeLoop.order) callAfter = true;
  });
  if (outside < 8) problems.push(`${outside} zero byte stores outside the loops, not the 8 of the word's wipe`);
  if (wipeLoop && !callAfter) problems.push('no call after the wipe loop (the free of the buffer)');
  return { ok: problems.length === 0, problems, zeroStoresInLoop: wipeLoop?.zero ?? 0, zeroStoresOutside: outside };
}

/** The verdict on a whole printed module. */
export function checkWat(wat) {
  const funcs = functionsOf(wat);
  const { reach, callees } = rngReaching(wat, funcs);
  const cands = funcs.filter(
    (f) =>
      /\(select\s*\(i32\.const 4096\)/.test(f.text) &&
      f.text.includes('(i64.const -4294967295)') &&
      callees.get(f.name).some((c) => reach.has(c)),
  );
  if (cands.length !== 1) {
    return { ok: false, problems: [`${cands.length} functions hold the fill_felts markers, not one`], name: null };
  }
  const lines = cands[0].text.split('\n').length;
  if (lines > MAX_LINES) {
    return { ok: false, problems: [`fill_felts is inlined into ${cands[0].name} (${lines} lines): check the wipe by hand`], name: cands[0].name, lines };
  }
  return { ...checkFillFelts(parseSexpr(cands[0].text)), name: cands[0].name, lines };
}

function main(argv) {
  if (argv.length > 1) {
    console.error('usage: node scripts/ci/wasm-wipe-v2.mjs [blob]');
    return 2;
  }
  const blob = resolve(REPO, argv[0] ?? CANONICAL);
  if (!existsSync(blob)) {
    console.error(`wasm-wipe-v2: ${blob} not found`);
    return 2;
  }
  const r = spawnSync('wasm-opt', [blob, '-all', '--print'], {
    encoding: 'utf8',
    maxBuffer: 1 << 30,
  });
  if (r.status !== 0 || !r.stdout) {
    console.error(`wasm-wipe-v2: wasm-opt --print failed (${r.status ?? r.error?.message}): ${(r.stderr || '').slice(0, 400)}`);
    return 2;
  }
  const v = checkWat(r.stdout);
  if (!v.ok) {
    console.log(`WASM-WIPE-V2 FAIL: ${blob}${v.name ? ` (fill_felts ${v.name})` : ''}`);
    for (const p of v.problems) console.log(`  - ${p}`);
    return 1;
  }
  console.log(
    `WASM-WIPE-V2 PASS: ${blob}: fill_felts is ${v.name} (${v.lines} lines); a loop of ${v.zeroStoresInLoop} zero byte ` +
      `stores (the buffer), ${v.zeroStoresOutside} zero byte stores outside the loops (the word), then a call (the free)`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
