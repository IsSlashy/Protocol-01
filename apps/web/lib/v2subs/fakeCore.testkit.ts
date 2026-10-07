// Test kit: a simulated client core and chain for the subscription wallet tests (never wired into
// the app). Commitments and nullifiers are the real Poseidon2 values of pay-core/subs-v2.
import {
  d4Hex, envOwner, leafOf, noteX, nfClaim, randomFelts, type D4, type VjsSpec,
} from '@protocol-01/pay-core/subs-v2';
import type { MatureNote, SubsCore, SyncBatch } from './coreAdapter';

export interface FakeChain {
  slot: number;
  landed: Array<{ cm: string; slot: number; idx: number; g: number; era: number }>;
  nullifiers: Array<{ nf: string; slot: number }>;
  vjs: Array<{ slot: number; spec: VjsSpec }>;
}

export function fakeCore(opts: { a?: bigint; notes?: MatureNote[]; latency?: number } = {}) {
  const chain: FakeChain = { slot: 1_000, landed: [], nullifiers: [], vjs: [] };
  const backups = new Map<string, Uint8Array>();
  const confirmed = new Set<string>();
  let failBackup = false;
  let nextIdx = 0;
  const nk: D4 = randomFelts(4) as unknown as D4;
  const notes: MatureNote[] = opts.notes ?? [];
  const nfOfNote = new Map<string, D4>();
  const listeners: Array<(b: SyncBatch) => void> = [];
  const a = opts.a ?? 0n;
  const pool = { a, F: 650_000n, V_min: 2_250_000n, C_note: 10_000_000_000n, E: 750, W: 1_500, currentSlot: 0, slotMs: 400 };
  let onSend: ((spec: VjsSpec) => void) | null = null;

  const core: SubsCore = {
    nk: () => nk,
    backup: {
      async writePending(id, bytes) {
        if (failBackup) throw new Error('medium unreachable');
        backups.set(id, bytes);
      },
      async confirm(id) {
        confirmed.add(id);
      },
      async clear(id) {
        backups.delete(id);
      },
    },
    matureNotes: async () => notes.slice(),
    async nullifierOf(id) {
      if (!nfOfNote.has(id)) nfOfNote.set(id, randomFelts(4) as unknown as D4);
      return nfOfNote.get(id)!;
    },
    async sendVjs(spec) {
      onSend?.(spec);
      chain.slot += opts.latency ?? 75;
      const slot = chain.slot;
      chain.vjs.push({ slot, spec });
      const cms: string[] = [];
      const nfs: string[] = [];
      const idxs: number[] = [];
      let rho: D4 = randomFelts(4) as unknown as D4;
      for (const inp of spec.inputs) {
        if (inp.kind === 'own') {
          const nf = await core.nullifierOf(inp.noteId);
          nfs.push(d4Hex(nf));
          if (nfs.length === 1) rho = nf;
          const i = notes.findIndex((n) => n.id === inp.noteId);
          if (i >= 0) notes.splice(i, 1);
        } else {
          const o = inp.opening;
          const leaf = leafOf(o.P, o.a, 4n, o.rho, noteX(envOwner(o.oS, o.oM, BigInt(o.tDue)), o.psi, o.r), o.r);
          const e = chain.landed.find((l) => l.cm === d4Hex(leaf));
          nfs.push(d4Hex(nfClaim(leaf, o.rho, o.psi, BigInt(e?.idx ?? 0), BigInt(e?.g ?? 0), BigInt(e?.era ?? 0))));
        }
      }
      for (const out of spec.outputs) {
        const idx = nextIdx++;
        idxs.push(idx);
        let cm: string;
        if (out.kind === 'envelope') cm = d4Hex(leafOf(out.v, a, 4n, rho, noteX(out.o, out.psi, out.r), out.r));
        else cm = d4Hex(randomFelts(4) as unknown as D4);
        cms.push(cm);
        chain.landed.push({ cm, slot, idx, g: 0, era: 0 });
        if (out.kind !== 'envelope' && out.v > 0n) notes.push({ id: `n${idx}`, v: out.v, g: 0, idx, era: 0, kind: 0 });
      }
      for (const nf of nfs) chain.nullifiers.push({ nf, slot });
      return { attempts: 1, landedSlot: slot, cm: [cms[0], cms[1]], nf: [nfs[0], nfs[1] ?? ''], idx: [idxs[0], idxs[1]], g: 0, era: 0 };
    },
    guard: async () => ({ ok: true, crowd: 50, threshold: 10 }),
    pool: async () => ({ ...pool, currentSlot: chain.slot }),
    onSync(cb) {
      listeners.push(cb);
      return () => listeners.splice(listeners.indexOf(cb), 1);
    },
  };
  return {
    core, chain, backups, confirmed, notes,
    setFailBackup: (v: boolean) => (failBackup = v),
    setOnSend: (f: ((spec: VjsSpec) => void) | null) => (onSend = f),
  };
}
