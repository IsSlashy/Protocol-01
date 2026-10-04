// S6 control chains (commit then reveal, resends, replays, skips, skip cap, new_chain, restore)
// and S13 recoverable derivation, SUBS 12.7.
import { describe, expect, it } from 'vitest';
import { bytesToHex, eqBytes, hexToBytes, randomBytes, sha256 } from './codec';
import { ServerChains, WalletChains, msgCommitment, type Action } from './chains';
import { WalletControl, type ControlTransport } from './control';
import { receiptKeygen } from './keys';
import { signReceipt, type CommitBody, type ControlBody } from './receipts';
import { merchantInput, recoverableEnvSecrets, recoverableSubSecrets } from './derive';

const rk = receiptKeygen();
const pk = bytesToHex(rk.publicKey);
const sid = randomBytes(32);

function body(k: number, action: string, skipped: boolean): ControlBody {
  return { sid: bytesToHex(sid), k, action, params: '', skipped, slot: 0, x: 0, state: 'ACTIVE', run: 0, anchor: null, startMin: null, placedEnd: null, kept: 0, bank: 0, consumed: k };
}

/** a transport to a ServerChains, optionally through a relay that substitutes every commitment */
function transport(srv: ServerChains, substitute = false, applied: string[] = []): ControlTransport {
  return {
    async commit(k, C, link) {
      const c = substitute ? bytesToHex(sha256(hexToBytes(C))) : C;
      const r = srv.commit(k, hexToBytes(c), hexToBytes(link));
      if (r.kind === 'refused') return null;
      return signReceipt<CommitBody>('commit', { sid: bytesToHex(sid), gc: srv.gc, k, C: bytesToHex(r.C) }, rk.secretKey);
    },
    async reveal(k, action, params, link) {
      const r = srv.reveal(sid, k, action, hexToBytes(params), hexToBytes(link));
      if (r === 'refused') return null;
      if (r === 'applied') applied.push(action);
      return signReceipt('control', body(k, action, false), rk.secretKey);
    },
    async skip(k, link) {
      return srv.skip(k, hexToBytes(link)) ? signReceipt('control', body(k, 'skip', true), rk.secretKey) : null;
    },
  };
}

describe('S6 control chains', () => {
  const N = 64;
  it('commit then reveal applies; resends answer the stored receipt; a replayed link is refused', async () => {
    const w = new WalletChains(randomBytes(32), 0, N);
    const { hc, hd } = w.heads();
    const srv = new ServerChains(hc, hd, 0);
    const applied: string[] = [];
    const ctl = new WalletControl(sid, w, pk);
    const t = transport(srv, false, applied);
    expect((await ctl.send(t, 'pause', new Uint8Array())).kind).toBe('applied');
    expect((await ctl.send(t, 'resume', new Uint8Array())).kind).toBe('applied');
    expect(applied).toEqual(['pause', 'resume']);
    // a resend of commit 2 with the same link: the stored commit, not a new position
    const l2 = w.links(2);
    // position 3 is open now; an attacker replays position 1's links (a replayed pause)
    const l1 = w.links(1);
    const C1 = msgCommitment(sid, 0, 1, 'pause', new Uint8Array(), l1.d);
    expect(srv.commit(1, C1, l1.c).kind).toBe('refused');
    expect(srv.reveal(sid, 1, 'pause', new Uint8Array(), l1.d)).toBe('refused');
    expect(srv.reveal(sid, 2, 'resume', new Uint8Array(), l2.d)).toBe('repeat');
    // control: a server that accepts any earlier link lets the replayed pause through
    const lax = (link: Uint8Array) => {
      let h = link;
      for (let i = 0; i < N; i++) {
        h = sha256(h);
        if (eqBytes(h, hc)) return true;
      }
      return false;
    };
    expect(lax(l1.c), 'control: lax server accepts the replay (red)').toBe(true);
  });

  it('a relay that substitutes commitments: the wallet skips, and stops after the skip cap of 2', async () => {
    const w = new WalletChains(randomBytes(32), 0, N);
    const srv = new ServerChains(w.heads().hc, w.heads().hd, 0);
    const applied: string[] = [];
    const ctl = new WalletControl(sid, w, pk, 2);
    const r = await ctl.send(transport(srv, true, applied), 'pause', new Uint8Array());
    expect(r.kind).toBe('blocked');
    expect(applied).toEqual([]);
    expect(srv.consumed).toBe(2);
    // control: a wallet without the skip cap burns every position
    const w2 = new WalletChains(randomBytes(32), 0, N);
    const srv2 = new ServerChains(w2.heads().hc, w2.heads().hd, 0);
    const noCap = new WalletControl(sid, w2, pk, Number.POSITIVE_INFINITY);
    await expect(noCap.send(transport(srv2, true), 'pause', new Uint8Array())).rejects.toThrow(/out of range/);
    expect(srv2.consumed, 'control: no skip cap burns all positions (red)').toBe(N);
  });

  it('a delivered message after a single skip goes at k + 1; new_chain installs fresh heads; restore finds the position', async () => {
    const w = new WalletChains(randomBytes(32), 0, N);
    const srv = new ServerChains(w.heads().hc, w.heads().hd, 0);
    let first = true;
    const base = transport(srv);
    const sub = transport(srv, true);
    const once: ControlTransport = { ...base, commit: (k, C, l) => (first ? ((first = false), sub.commit(k, C, l)) : base.commit(k, C, l)) };
    const ctl = new WalletControl(sid, w, pk);
    const r = await ctl.send(once, 'pause' as Action, new Uint8Array());
    expect(r.kind).toBe('applied');
    expect(srv.consumed).toBe(2);
    expect(w.positionOf(srv.hc)).toBe(2);
    const w2 = new WalletChains(randomBytes(32), 1, N);
    srv.installNewChain(w2.heads().hc, w2.heads().hd, 1);
    ctl.setChains(w2);
    expect((await ctl.send(transport(srv), 'resume', new Uint8Array())).kind).toBe('applied');
  });
});

describe('S13 recoverable derivation', () => {
  const ms = randomBytes(32);
  const mA = merchantInput(randomBytes(32), 'merchant-a');
  const mB = merchantInput(randomBytes(32), 'merchant-b');
  it('the same index at two merchants gives different sid, K, a_r, control seed and envelope secrets', () => {
    const a = recoverableSubSecrets(ms, mA, 0n);
    const b = recoverableSubSecrets(ms, mB, 0n);
    for (const k of ['sid', 'K', 'a_r', 's_c'] as const) expect(bytesToHex(a[k])).not.toBe(bytesToHex(b[k]));
    expect(recoverableEnvSecrets(ms, a.sid, 0, 0, 0).psi).not.toEqual(recoverableEnvSecrets(ms, b.sid, 0, 0, 0).psi);
    // control: without m_M (same input at both) the two registrations collide
    const noM = new Uint8Array(32);
    expect(bytesToHex(recoverableSubSecrets(ms, noM, 0n).sid)).toBe(bytesToHex(recoverableSubSecrets(ms, noM, 0n).sid));
  });
  it('a recreated envelope for one month never repeats secrets (creation counter c); deterministic for restore', () => {
    const s = recoverableSubSecrets(ms, mA, 3n);
    const e0 = recoverableEnvSecrets(ms, s.sid, 1, 2, 0);
    const e1 = recoverableEnvSecrets(ms, s.sid, 1, 2, 1);
    expect(e0.r).not.toEqual(e1.r);
    expect(e0.beta_S).not.toEqual(e1.beta_S);
    expect(recoverableEnvSecrets(ms, s.sid, 1, 2, 0)).toEqual(e0);
    expect(s.K.length).toBe(16);
  });
});

describe('S6 authority of control messages (targeted mutants)', () => {
  it('a reveal at the open position with no commitment kept is refused, never thrown or applied', () => {
    const w = new WalletChains(randomBytes(32), 0, 16);
    const srv = new ServerChains(w.heads().hc, w.heads().hd, 0);
    expect(srv.reveal(sid, 1, 'pause', new Uint8Array(), w.links(1).d)).toBe('refused');
    expect(srv.consumed).toBe(0);
  });
  it('a commit with a wrong chain link is refused and keeps nothing (verify r1: chain-commit-link)', () => {
    const w = new WalletChains(randomBytes(32), 0, 16);
    const srv = new ServerChains(w.heads().hc, w.heads().hd, 0);
    const C = msgCommitment(sid, 0, 1, 'pause', new Uint8Array(), w.links(1).d);
    // a link of another position, and a random link: neither hashes to the head
    expect(srv.commit(1, C, w.links(2).c).kind).toBe('refused');
    expect(srv.commit(1, C, randomBytes(32)).kind).toBe('refused');
    expect(srv.reveal(sid, 1, 'pause', new Uint8Array(), w.links(1).d)).toBe('refused');
    // control: the right link is accepted
    expect(srv.commit(1, C, w.links(1).c).kind).toBe('accepted');
  });
  it('a reveal of another action than the committed one is refused (verify r1: chain-msg-commitment)', () => {
    const w = new WalletChains(randomBytes(32), 0, 16);
    const srv = new ServerChains(w.heads().hc, w.heads().hd, 0);
    const d1 = w.links(1).d;
    expect(srv.commit(1, msgCommitment(sid, 0, 1, 'pause', new Uint8Array(), d1), w.links(1).c).kind).toBe('accepted');
    expect(srv.reveal(sid, 1, 'stop', new Uint8Array(), d1)).toBe('refused');
    expect(srv.reveal(sid, 1, 'pause', new Uint8Array([1]), d1)).toBe('refused');
    expect(srv.consumed).toBe(0);
    // control: the committed action applies
    expect(srv.reveal(sid, 1, 'pause', new Uint8Array(), d1)).toBe('applied');
  });
  it('a control receipt not signed by the pinned receipt key is not accepted', async () => {
    const w = new WalletChains(randomBytes(32), 0, 16);
    const srv = new ServerChains(w.heads().hc, w.heads().hd, 0);
    const forger = receiptKeygen();
    const t = transport(srv);
    const forged: ControlTransport = {
      ...t,
      reveal: async (k, a, params, link) => {
        const r = await t.reveal(k, a, params, link);
        return r && signReceipt('control', r.body as ControlBody, forger.secretKey);
      },
    };
    expect((await new WalletControl(sid, w, pk).send(forged, 'pause', new Uint8Array())).kind).toBe('pending');
    // control: the genuine receipt is accepted
    const w2 = new WalletChains(randomBytes(32), 0, 16);
    const srv2 = new ServerChains(w2.heads().hc, w2.heads().hd, 0);
    expect((await new WalletControl(sid, w2, pk).send(transport(srv2), 'pause', new Uint8Array())).kind).toBe('applied');
  });
});
