/**
 * Audit 2026-12-04, W-2: only the data lines the pool program wrote are pool events (chain/poolLogFrames.ts).
 */
import { describe, expect, it } from 'vitest';
import { poolDataFields } from '../src/chain/poolLogFrames.js';
import { poolLogsOf } from '../src/chain/logs.js';
import { ZK_SHIELDED } from '../src/chain/ix.js';
import { concat, u32le, u64le } from '../src/felt.js';

const POOL = 'Poo' + '2'.repeat(41); // synthetic: base58 text of a program id's length, not a real address
const OTHER = '11111111111111111111111111111111';
const EVIL = 'EviL1111111111111111111111111111111111111111'.replace(/[Il0O]/g, '2');
const b64 = (s: string) => Buffer.from(s).toString('base64');
const data = (...fields: string[]) => `Program data: ${fields.map(b64).join(' ')}`;
const text = (fs: Uint8Array[]) => fs.map((f) => Buffer.from(f).toString());
const enter = (id: string, depth: number) => `Program ${id} invoke [${depth}]`;
const ok = (id: string) => `Program ${id} success`;

describe('pool data lines by their author', () => {
  it('the ids of this file are base58 text of a program id length', () => {
    for (const id of [POOL, OTHER, EVIL]) expect(id).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  });

  it('a data line inside the pool frame is read, with every field, in order', () => {
    const logs = [enter(POOL, 1), 'Program log: Instruction: VpVjs', data('P1V2VJS-a', 'P1V2CKP-b'), `Program ${POOL} consumed 5 of 9 compute units`, ok(POOL)];
    expect(text(poolDataFields(logs, POOL))).toEqual(['P1V2VJS-a', 'P1V2CKP-b']);
  });

  it('a data line of another program in the same transaction is not read (the forgery)', () => {
    const logs = [enter(EVIL, 1), data('P1V2VJS-forged'), ok(EVIL), enter(POOL, 1), data('P1V2DEP-real'), ok(POOL)];
    expect(text(poolDataFields(logs, POOL))).toEqual(['P1V2DEP-real']);
    // and with no pool call at all, nothing
    expect(poolDataFields([enter(EVIL, 1), data('P1V2VJS-forged'), ok(EVIL)], POOL)).toEqual([]);
  });

  it('a data line with no open frame is not read', () => {
    expect(poolDataFields([data('P1V2VJS-bare')], POOL)).toEqual([]);
    expect(poolDataFields([enter(POOL, 1), ok(POOL), data('P1V2VJS-after')], POOL)).toEqual([]);
  });

  it('inside a program the pool calls, the lines are the callee\'s, and the pool\'s again after it returns', () => {
    const logs = [enter(POOL, 1), data('P1V2-before'), enter(OTHER, 2), data('P1V2VJS-callee'), ok(OTHER), data('P1V2-after'), ok(POOL)];
    expect(text(poolDataFields(logs, POOL))).toEqual(['P1V2-before', 'P1V2-after']);
  });

  it('the pool called by another program is still the author of its own lines', () => {
    const logs = [enter(EVIL, 1), data('P1V2VJS-outer'), enter(POOL, 2), data('P1V2FLB-inner'), ok(POOL), data('P1V2VJS-outer2'), ok(EVIL)];
    expect(text(poolDataFields(logs, POOL))).toEqual(['P1V2FLB-inner']);
  });

  it('a printed text cannot open or close a frame', () => {
    const logs = [
      enter(EVIL, 1),
      `Program log: Program ${POOL} invoke [2]`,
      'Program log: invoke [2]',
      data('P1V2VJS-forged'),
      'Program log: success',
      `Program log: Program ${POOL} success`,
      ok(EVIL),
    ];
    expect(poolDataFields(logs, POOL)).toEqual([]);
  });

  it('a failed frame closes like a successful one', () => {
    const logs = [enter(EVIL, 1), enter(POOL, 2), data('P1V2-x'), `Program ${POOL} failed: custom program error: 0x2393`, data('P1V2VJS-forged'), `Program ${EVIL} failed: custom program error: 0x2393`];
    expect(text(poolDataFields(logs, POOL))).toEqual(['P1V2-x']);
  });

  it('a broken frame structure ends the read: what came before stays, nothing after is trusted', () => {
    // depth that does not follow
    expect(text(poolDataFields([enter(POOL, 1), data('P1V2-a'), enter(OTHER, 3), ok(OTHER), data('P1V2-b'), ok(POOL)], POOL))).toEqual(['P1V2-a']);
    expect(poolDataFields([enter(POOL, 2), data('P1V2-a'), ok(POOL)], POOL)).toEqual([]);
    // a close that does not match the innermost frame
    expect(text(poolDataFields([enter(POOL, 1), data('P1V2-a'), enter(OTHER, 2), ok(POOL), data('P1V2-b')], POOL))).toEqual(['P1V2-a']);
    // a close with nothing open
    expect(poolDataFields([ok(POOL), enter(POOL, 1), data('P1V2-a'), ok(POOL)], POOL)).toEqual([]);
  });

  it('a truncated log ends the read', () => {
    const logs = [enter(POOL, 1), data('P1V2-a'), 'Log truncated', data('P1V2-b'), ok(POOL)];
    expect(text(poolDataFields(logs, POOL))).toEqual(['P1V2-a']);
  });

  it('a data line that is not base64 fields is skipped whole, and the read goes on', () => {
    const logs = [enter(POOL, 1), `Program data: ${b64('P1V2-a')} not*base64`, 'Program data: abc', data('P1V2-b'), ok(POOL)];
    expect(text(poolDataFields(logs, POOL))).toEqual(['P1V2-b']);
  });

  it('a second pool call in one transaction is read too', () => {
    const logs = [enter(POOL, 1), data('P1V2-a'), ok(POOL), enter(OTHER, 1), ok(OTHER), enter(POOL, 1), data('P1V2-b'), ok(POOL)];
    expect(text(poolDataFields(logs, POOL))).toEqual(['P1V2-a', 'P1V2-b']);
  });

  it('another id is another author, even one character apart', () => {
    const near = POOL.slice(0, -1) + (POOL.endsWith('c') ? 'd' : 'c');
    expect(poolDataFields([enter(near, 1), data('P1V2VJS-x'), ok(near)], POOL)).toEqual([]);
  });

  it('poolLogsOf (the classic relay tail and the site metrics): a VJS line counts only inside the pool frame', () => {
    const z = new Uint8Array(32);
    const vjs = concat(new TextEncoder().encode('P1V2VJS'), u32le(0), z.map(() => 7), z, z, z, u32le(0), u32le(0), u32le(1), u64le(0n), u64le(1n), z, u64le(0n));
    const line = `Program data: ${Buffer.from(vjs).toString('base64')}`;
    const pool = ZK_SHIELDED.toBase58();
    expect(poolLogsOf([enter(pool, 1), line, ok(pool)]).map((l) => l.kind)).toEqual(['vjs']);
    expect(poolLogsOf([line])).toEqual([]);
    expect(poolLogsOf([enter(OTHER, 1), line, ok(OTHER)])).toEqual([]);
    expect(poolLogsOf([enter(pool, 1), enter(OTHER, 2), line, ok(OTHER), ok(pool)])).toEqual([]);
    expect(poolLogsOf([enter(OTHER, 1), line, ok(OTHER)], OTHER).map((l) => l.kind)).toEqual(['vjs']);
  });
});
