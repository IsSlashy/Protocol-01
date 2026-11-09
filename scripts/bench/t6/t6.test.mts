/**
 * T6 (lane t6): offline tests of the measurement tools. No network: the live parts are never reached here.
 *   node node_modules/tsx/dist/cli.mjs --test scripts/bench/t6/t6.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gate, GO_ENV, GO_PHRASE } from './liveGate.mts';
import { b58decode, isVjs, pathOf, stageHead, stageWriteOf, statementOf, STAGE_HEAD, PI_B_DEP, PI_T_HI, PI_T_LO } from './proofAge.mts';
import { stageWrites } from '../../../packages/pool-core/src/chain/flow.ts';
import { disc, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { PUBLIC_FELTS } from '../../../packages/pool-core/src/constants.ts';
import { generate, KINDS } from './records.mts';
import { RECORD_BYTES } from '../../../packages/pool-core/src/constants.ts';

test('the gate is a dry run by default and refuses --live without the founder phrase', () => {
  assert.deepEqual(gate([], {}), { live: false });
  assert.deepEqual(gate(['--n', '5'], { [GO_ENV]: GO_PHRASE }), { live: false });
  assert.ok('refused' in gate(['--live'], {}));
  assert.ok('refused' in gate(['--live'], { [GO_ENV]: 'yes' }));
  assert.ok('refused' in gate(['--live'], { [GO_ENV]: `${GO_PHRASE} ` }));
  assert.ok('refused' in gate(['--live', '--dry-run'], { [GO_ENV]: GO_PHRASE }));
  assert.deepEqual(gate(['--live'], { [GO_ENV]: GO_PHRASE }), { live: true });
});

test('the stage head round-trips through the real vp_stage_write builder, pieces in any order', () => {
  // a stage payload as chain/nft.ts stagePayload lays it out: 40 x u64 LE, the row u64, then R_w and two witnesses
  const payload = new Uint8Array(PUBLIC_FELTS * 8 + 8 + 32 + 2 * 220);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 7 + 3) & 0xff;
  const dv = new DataView(payload.buffer);
  dv.setBigUint64(PI_T_LO * 8, 412_345_678n, true);
  dv.setBigUint64(PI_T_HI * 8, 412_345_678n + 2_250n, true);
  dv.setBigUint64(PI_B_DEP * 8, 9_876n, true);
  dv.setBigUint64(PUBLIC_FELTS * 8, 4_242n, true);
  const ixs = stageWrites(ZK_SHIELDED, payload, 300).map((t) => t[0]);
  assert.ok(ixs.length >= 2, 'several pieces');
  const pieces = ixs.map((ix) => stageWriteOf(new Uint8Array(ix.data))!).reverse();
  assert.ok(pieces.every((p) => p !== null));
  const head = stageHead(pieces)!;
  assert.equal(head.length, STAGE_HEAD);
  assert.deepEqual(statementOf(head), { tLo: 412_345_678n, tHi: 412_345_678n + 2_250n, bDep: 9_876n, row: 4_242n });
  // a missing piece leaves the head uncovered
  assert.equal(stageHead(pieces.filter((p) => p.offset !== 0)), null);
  // other instructions are not stage writes
  assert.equal(stageWriteOf(new Uint8Array(disc('vp_vjs'))), null);
  assert.ok(isVjs(new Uint8Array(disc('vp_vjs'))));
  assert.ok(!isVjs(new Uint8Array(ixs[0].data)));
});

test('the path class: below E only an immediate send', () => {
  assert.equal(pathOf(0n), 'immediate');
  assert.equal(pathOf(749n), 'immediate');
  assert.equal(pathOf(750n), 'either');
  assert.equal(pathOf(2_100n), 'either');
});

test('base58 decoding matches a known key', () => {
  const k = ZK_SHIELDED.toBase58();
  assert.deepEqual(b58decode(k), ZK_SHIELDED.toBytes());
  assert.deepEqual(b58decode('1112'), Uint8Array.from([0, 0, 0, 1]));
});

test('the record generator writes records of 1,344 bytes for every kind, none repeated', () => {
  for (const kind of KINDS) {
    const b = generate(kind, 3);
    assert.equal(b.length, 3 * RECORD_BYTES);
    const rows = [0, 1, 2].map((i) => Buffer.from(b.subarray(i * RECORD_BYTES, (i + 1) * RECORD_BYTES)).toString('hex'));
    assert.equal(new Set(rows).size, 3, kind);
  }
});
