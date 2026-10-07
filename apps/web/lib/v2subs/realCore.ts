// The subscription wallet's core (SubsCore) over the real client core (pool-core createStyxWallet): the envelope VJS
// through sendEnvelopeVjs (immediate send through our relayer, like every payment), owner digests and nullifiers
// computed in the core (nk never leaves it), the lane's records in the core's vault, and each sync's landed outputs
// and nullifiers. Every read goes through the core's own sync (the app's sealed read route, point 86): nothing here
// opens a connection of its own.
import { bytesToFelts, feltsToBytes, pkFromLimbs, type OwnNote, type StyxWallet } from '@protocol-01/pool-core';
import { d4Hex, envelopeLeaf, type D4, type EnvelopeInput, type Felt } from '@protocol-01/pay-core/subs-v2';
import type { MatureNote, SubsCore } from './coreAdapter';

const d4 = (b: Uint8Array): D4 => bytesToFelts(b) as unknown as D4;
const hexOf = (b: Uint8Array): string => d4Hex(d4(b));
const bytes = (f: readonly Felt[]): Uint8Array => feltsToBytes([...f]);

export interface RealCoreOptions {
  /** the chain's current slot (the app's clock read) */
  clock: () => Promise<bigint>;
  /** how long a creation waits for its landing to show in the synced windows (its leaf index), ms */
  landingWaitMs?: number;
  /** pause between two syncs while it waits, ms */
  pollMs?: number;
}

export function realSubsCore(wallet: StyxWallet, o: RealCoreOptions): SubsCore {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** the leaf index of a landed output, syncing until its epoch is in the windows */
  async function landing(cm: Uint8Array): Promise<{ idx: number; g: bigint }> {
    const until = Date.now() + (o.landingWaitMs ?? 900_000);
    for (;;) {
      const at = wallet.landingOf(cm);
      if (at) return at;
      if (Date.now() > until) throw new Error('the landing is not in the synced windows yet');
      await wait(o.pollMs ?? 20_000);
      try { await wallet.sync(); } catch { /* the next round syncs again */ }
    }
  }

  function envelopeNote(e: EnvelopeInput): OwnNote {
    const op = e.opening;
    const cm = bytes(envelopeLeaf(op));
    const at = wallet.landingOf(cm);
    if (!at) throw new Error('this envelope is not in the synced windows');
    const r = bytes(op.r);
    return {
      id: `env:${hexOf(cm)}`, v: op.P, a: op.a, kind: 0, okind: 2, d: e.d, beta: bytes(e.beta), rho: bytes(op.rho), psi: bytes(op.psi), r, s: r,
      cm, idx: at.idx, g: at.g, era: wallet.subsPool().era, state: 'ready', env: { oS: bytes(op.oS), pkM: pkFromLimbs(bytes(op.pkM))!, tDue: BigInt(op.tDue) },
    };
  }

  return {
    ownerDigest: (d, beta) => d4(wallet.ownerDigest(d, bytes(beta))),
    backup: {
      writePending: (id, b) => wallet.subsRecords.put(id, b),
      confirm: (id) => wallet.subsRecords.confirm(id),
      clear: (id) => wallet.subsRecords.clear(id),
    },
    async matureNotes(): Promise<MatureNote[]> {
      return wallet.notes()
        .filter((n) => n.state === 'ready' && n.okind === 0 && n.idx !== undefined)
        .map((n) => ({ id: n.id, v: n.v, g: Number(n.g ?? 0n), idx: n.idx!, era: Number(n.era ?? 0n), kind: n.kind }));
    },
    async nullifierOf(id) {
      return d4(wallet.nullifierOf(id));
    },
    async sendVjs(spec) {
      let res: Awaited<ReturnType<StyxWallet['sendEnvelopeVjs']>>;
      if (spec.purpose === 'creation') {
        const env = spec.outputs[0];
        if (env.kind !== 'envelope') throw new Error('a creation names its envelope as output 1');
        res = await wallet.sendEnvelopeVjs({
          kind: 'create', o: bytes(env.o), psi: bytes(env.psi), r: bytes(env.r), price: env.v,
          noteIds: spec.inputs.map((i) => (i.kind === 'own' ? i.noteId : '')),
        });
      } else {
        const envs = spec.inputs.map((i) => {
          if (i.kind !== 'envelope') throw new Error('a take-back or a draw spends envelopes only');
          return envelopeNote(i);
        });
        res = await wallet.sendEnvelopeVjs({ kind: 'spend', envelopes: envs });
      }
      const l1 = res.idx ? { idx: res.idx[0] } : await landing(res.cm[0]);
      const l2 = res.idx ? { idx: res.idx[1] } : await landing(res.cm[1]);
      return {
        attempts: res.attempts, landedSlot: Number(res.slot), cm: [hexOf(res.cm[0]), hexOf(res.cm[1])], nf: [hexOf(res.nf1), hexOf(res.nf2)],
        idx: [l1.idx, l2.idx], g: Number(res.g), era: Number(res.era),
      };
    },
    async guard(amountLamports, plannedSlot) {
      const g = wallet.envelopeGuard(amountLamports);
      const slotMs = wallet.subsPool().slotMs;
      return { ok: g.ok, crowd: g.crowd, threshold: g.threshold, ...(g.ok || g.waitSeconds === null ? {} : { waitUntilSlot: plannedSlot + Math.ceil((g.waitSeconds * 1000) / slotMs) }) };
    },
    async pool() {
      const p = wallet.subsPool();
      return { a: p.a, F: p.F, V_min: p.V_min, C_note: p.C_note, E: p.E, W: p.W, currentSlot: Number(await o.clock()), slotMs: p.slotMs };
    },
    onSync(cb) {
      return wallet.onSync((b) => {
        const era = Number(wallet.subsPool().era);
        cb({
          frontier: Number(b.frontier),
          landed: b.landed.map((l) => ({ cm: hexOf(l.cm), slot: Number(l.slot), idx: l.idx, g: Number(l.g), era })),
          nullifiers: b.nullifiers.map((n) => ({ nf: hexOf(n.nf), slot: Number(n.slot) })),
        });
      });
    },
  };
}
