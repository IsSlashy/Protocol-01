// Generated 2026-11-30 by the v1-envelopes code lane from 3f9db78c packages/pool-core/test/fixture.ts: imports retargeted to
// envelope-runtime/src (the runtime copy on master) or, where the copy imports shared code, to src. Do not edit by hand.
/** Shared test fixture: a wallet, a local tree with own deposit notes, a builder context. */
import { loadEnvelopeWasm as loadV2WasmNode } from './envelopeWasm.js';
import { LocalTree, NoteHashes } from '../../envelope-runtime/src/hashes.js';
import { deriveKeys, newMasterSecret } from '../../envelope-runtime/src/keys.js';
import { depositLeaf, depositX, freshNoteSecrets, freshRequestSecret, type OwnNote, type RequestCode } from '../../envelope-runtime/src/notes.js';
import { platformCsprng, type Csprng } from '../../src/rng.js';
import { MemoryMedium, MemoryStore, Vault } from '../../envelope-runtime/src/vault.js';
import { DEFAULT_POOL_PARAMS } from '../../envelope-runtime/src/constants.js';
import { concat, u64le } from '../../src/felt.js';
import type { BuilderContext, RootContext } from '../../envelope-runtime/src/vjs.js';

export const w = loadV2WasmNode();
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
export function makeTree(wallet: Wallet, doors: bigint[], fillers = 3, at: { g?: bigint; era?: bigint } = {}) {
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
      cm: leaf, idx, g: at.g ?? 0n, era: at.era ?? 0n, landedAt: 1_000, state: 'ready',
    });
    seq += 1n;
  });
  pushFiller();
  return { tree, notes };
}

export function rootCtx(tree: LocalTree, at: { g?: bigint; era?: bigint } = {}): RootContext {
  return { root: tree.root(), siblings: (i) => tree.siblings(i), tLo: 1_000n, tHi: 2_500n, bDep: BigInt(tree.size), bExit: BigInt(tree.size), g: at.g ?? 0n, era: at.era ?? 0n };
}

export function builder(wallet: Wallet, extra: Partial<BuilderContext> = {}): BuilderContext {
  return {
    w, h, rng: platformCsprng, vault: wallet.vault, sk: wallet.keys.sk, nk: wallet.nk, self: wallet.keys.self,
    mode: wallet.mode, params: DEFAULT_POOL_PARAMS,
    pool: new Uint8Array(32).fill(7), deployment: new Uint8Array(32).fill(8), submitter: new Uint8Array(32).fill(9),
    ...extra,
  };
}

/** A payee's one-time request (the payee is another wallet). */
export function makeRequest(amount: bigint): { code: RequestCode; payee: Wallet } {
  const payee = makeWallet();
  const S = freshRequestSecret(platformCsprng);
  const beta = freshNoteSecrets(platformCsprng).beta;
  return { code: { version: 1, o: h.owner(payee.nk, 0n, beta), S, amount, expiry: 0n }, payee };
}

/** Every 16-byte window of a, as hex, for overlap checks. */
export function windows(a: Uint8Array, n = 16): Set<string> {
  const s = new Set<string>();
  for (let i = 0; i + n <= a.length; i++) s.add(Buffer.from(a.subarray(i, i + n)).toString('hex'));
  return s;
}
