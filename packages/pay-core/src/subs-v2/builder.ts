// VJS specs for envelopes (SPEC-DELTA-SUBSCRIPTIONS 1.3, 1.5, 1.6): one envelope per creation,
// its opening fixed across attempts, the other output redrawn by the core at every attempt;
// take-backs (rb 0) and draws (rb 1) two per VJS. PK = 0, v_out = 0, self or filler records.
// The core (wp9core vjs.buildEnvelopeCreation / buildTakeBack / buildDraw) proves them.
import type { D4, Felt } from './p2';
import type { EnvelopeOpening } from './envelope';

export interface OwnInput {
  kind: 'own';
  noteId: string;
  v: bigint;
  tree: number;
}
export interface EnvelopeInput {
  kind: 'envelope';
  opening: EnvelopeOpening;
  branch: 'takeback' | 'draw';
  /** the prover's own d and beta (d_S, beta_S or d_M, beta_M) */
  d: Felt;
  beta: Felt[];
  tree: number;
}
export type VjsInput = OwnInput | EnvelopeInput;

export interface EnvelopeOutput {
  kind: 'envelope';
  okind: 2;
  v: bigint;
  o: D4;
  psi: Felt[];
  r: Felt[];
}
/** an output the core redraws at every attempt */
export interface RedrawnOutput {
  kind: 'change' | 'dummy' | 'own';
  okind: 0;
  v: bigint;
}
/** a generic output as the core receives it (S15 check) */
export interface ClaimOutput {
  kind: 'claim';
  okind: 1;
  v: bigint;
  pk: Felt[];
}
export type VjsOutput = EnvelopeOutput | RedrawnOutput | ClaimOutput;

export interface VjsSpec {
  purpose: 'creation' | 'takeback' | 'draw';
  inputs: VjsInput[];
  outputs: [VjsOutput, VjsOutput];
  pk: 0;
  vOut: 0n;
  records: 'self-or-filler';
  mode: 'immediate';
}

export class BuildError extends Error {}

/** S15 (4.5): no okind' 1 output with a zero pk */
export function checkOutputs(outputs: readonly VjsOutput[]): void {
  for (const o of outputs) {
    if (o.kind === 'claim' && (o.pk.length === 0 || o.pk.every((x) => x === 0n))) throw new BuildError('claim output with pk = 0');
  }
  if (outputs.filter((o) => o.kind === 'envelope').length > 1) throw new BuildError('two envelopes in one VJS');
}

export function buildCreation(p: {
  envelope: EnvelopeOutput;
  inputs: OwnInput[];
  F: bigint;
  V_min: bigint;
}): VjsSpec {
  const { envelope, inputs, F, V_min } = p;
  if (inputs.length < 1 || inputs.length > 2) throw new BuildError('one or two inputs');
  if (new Set(inputs.map((i) => i.tree)).size !== 1) throw new BuildError('inputs of one tree');
  const total = inputs.reduce((a, i) => a + i.v, 0n);
  const change = total - envelope.v - F;
  if (change < 0n) throw new BuildError('insufficient: nothing partial');
  if (change > 0n && change < V_min) throw new BuildError('change below V_min');
  const second: RedrawnOutput = change === 0n ? { kind: 'dummy', okind: 0, v: 0n } : { kind: 'change', okind: 0, v: change };
  const outputs: [VjsOutput, VjsOutput] = [envelope, second];
  checkOutputs(outputs);
  return { purpose: 'creation', inputs, outputs, pk: 0, vOut: 0n, records: 'self-or-filler', mode: 'immediate' };
}

function spendEnvelopes(purpose: 'takeback' | 'draw', ins: EnvelopeInput[], F: bigint): VjsSpec {
  if (ins.length < 1 || ins.length > 2) throw new BuildError('one or two envelopes');
  if (new Set(ins.map((i) => i.tree)).size !== 1) throw new BuildError('envelopes of one tree');
  const branch = purpose === 'takeback' ? 'takeback' : 'draw';
  if (ins.some((i) => i.branch !== branch)) throw new BuildError('branch mismatch');
  const total = ins.reduce((a, i) => a + i.opening.P, 0n);
  const outputs: [VjsOutput, VjsOutput] = [{ kind: 'own', okind: 0, v: total - F }, { kind: 'dummy', okind: 0, v: 0n }];
  checkOutputs(outputs);
  return { purpose, inputs: ins, outputs, pk: 0, vOut: 0n, records: 'self-or-filler', mode: 'immediate' };
}

export const buildTakeBack = (ins: EnvelopeInput[], F: bigint): VjsSpec => spendEnvelopes('takeback', ins, F);
export const buildDraw = (ins: EnvelopeInput[], F: bigint): VjsSpec => spendEnvelopes('draw', ins, F);

/** pairs for take-backs or draws: two per VJS within one tree, the rest alone */
export function pairByTree<T extends { tree: number }>(xs: T[]): T[][] {
  const byTree = new Map<number, T[]>();
  for (const x of xs) byTree.set(x.tree, [...(byTree.get(x.tree) ?? []), x]);
  const out: T[][] = [];
  for (const g of byTree.values()) for (let i = 0; i < g.length; i += 2) out.push(g.slice(i, i + 2));
  return out;
}
