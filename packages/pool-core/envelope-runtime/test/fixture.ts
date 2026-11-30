/** Shared test fixture of the envelope runtime: its own v2 blob, a wallet, a local tree with own deposit notes, a builder context. */
import { loadV2WasmInline } from '../src/prover/inlineWasm';
import { LocalTree, NoteHashes } from '../src/hashes';
import { deriveKeys, newMasterSecret } from '../src/keys';
import { depositLeaf, depositX, freshNoteSecrets, type OwnNote } from '../src/notes';
import { platformCsprng, type Csprng } from '../../src/rng';
import { MemoryMedium, MemoryStore, Vault } from '../src/vault';
import { DEFAULT_POOL_PARAMS } from '../src/constants';
import { concat, u64le } from '../../src/felt';
import type { BuilderContext, RootContext } from '../src/vjs';

/** The blob every envelope page proves with: the inlined twin (src/prover/v2WasmData.ts). */
export const w = loadV2WasmInline();
/** Let the event loop run (timers, I/O, the test runner's RPC) before a blocking proof. */
export const tick = () => new Promise<void>((ok) => setTimeout(ok, 0));
export const h = new NoteHashes(w);

export function makeWallet(mode: 'everlasting' | 'recoverable' = 'everlasting', rng: Csprng = platformCsprng) {
  const keys = deriveKeys(newMasterSecret(rng));
  const nk = h.nk(keys.sk);
  const store = new MemoryStore();
  const medium = new MemoryMedium('usb');
  const vault = new Vault(store, [medium], keys.bk, rng, mode);
  return { keys, nk, store, medium, vault, mode };
}

export type Wallet = ReturnType<typeof makeWallet>;

/** A tree holding `fillers` foreign deposits and the given own deposit notes. */
export function makeTree(wallet: Wallet, doors: bigint[], fillers = 3) {
  const tree = new LocalTree(h);
  const notes: OwnNote[] = [];
  let seq = 0n;
  const pushFiller = () => {
    const f = freshNoteSecrets(platformCsprng);
    const { x } = depositX(h, f.beta.slice(0, 32), 0n, f.beta, f.psi, f.r);
    tree.append(depositLeaf(h, 5_000_000n, 0n, seq, x));
    seq += 1n;
  };
  for (let i = 0; i < fillers; i++) pushFiller();
  doors.forEach((door, n) => {
    const s = freshNoteSecrets(platformCsprng);
    const { x } = depositX(h, wallet.nk, 0n, s.beta, s.psi, s.r);
    const leaf = depositLeaf(h, door, 0n, seq, x);
    const idx = tree.append(leaf);
    notes.push({
      id: `dep${n}`, v: door, a: 0n, kind: 1, okind: 0, d: 0n, beta: s.beta,
      rho: concat(u64le(seq), new Uint8Array(24)), psi: s.psi, r: s.r, s: new Uint8Array(64),
      cm: leaf, idx, g: 0n, era: 0n, landedAt: 1_000, state: 'ready',
    });
    seq += 1n;
  });
  pushFiller();
  return { tree, notes };
}

export function rootCtx(tree: LocalTree): RootContext {
  return { root: tree.root(), siblings: (i) => tree.siblings(i), tLo: 1_000n, tHi: 2_500n, bDep: BigInt(tree.size), bExit: BigInt(tree.size), g: 0n, era: 0n };
}

export function builder(wallet: Wallet, extra: Partial<BuilderContext> = {}): BuilderContext {
  return {
    w, h, rng: platformCsprng, vault: wallet.vault, sk: wallet.keys.sk, nk: wallet.nk, self: wallet.keys.self,
    mode: wallet.mode, params: DEFAULT_POOL_PARAMS,
    pool: new Uint8Array(32).fill(7), deployment: new Uint8Array(32).fill(8), submitter: new Uint8Array(32).fill(9),
    ...extra,
  };
}
