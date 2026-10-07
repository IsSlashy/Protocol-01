/**
 * Builds what every method reads: the held transactions (anchors), the public
 * infrastructure, and the PARTIES the attacker ranks (the candidate set).
 *   receiver viewpoint: parties = depositors before the payment (the sender is one of them)
 *   sender viewpoint:   parties = addresses acting on the pool after the payment
 *                       (exit recipients, depositors, claim signers): the receiver's wallet may be one
 *   observer viewpoint: both sides, from public data only
 * Reads only the view (held) and the source. Never a ground-truth file.
 */
import { anchorDisc, namesOf, SYSTEM, COMPUTE_BUDGET } from './model.mjs';

const SYSVAR = /^Sysvar|^SysvarC|^Ed25519SigVerify|^KeccakSecp|^AddressLookupTab|^Token|^ATokenGP|^Memo/;

/** cfg: { programs: [ids], depositIx: [names] (anchor discriminators), v1Pools: { pool: denominationLamports },
 *  infra: [public infrastructure addresses], windowS, maturityS, hubMin } */
export function classify(t, cfg) {
  const discs = new Set((cfg.depositIx ?? []).map(anchorDisc));
  for (const ix of t.ixs) {
    if (!cfg.programs.includes(ix.program)) continue;
    if (discs.has(Buffer.from(ix.data.subarray(0, 8)).toString('hex'))) {
      const amount = ix.data.length >= 16 ? Number(Buffer.from(ix.data).readBigUInt64LE(8)) : null;
      return { kind: 'deposit', depositor: t.feePayer, amount, data: ix.data };
    }
  }
  for (const [pool, denom] of Object.entries(cfg.v1Pools ?? {})) {
    if (t.keys.includes(pool) && t.deltas && (t.deltas[t.feePayer] ?? 0) <= -denom) return { kind: 'deposit', depositor: t.feePayer, amount: denom, data: null };
  }
  return { kind: t.programs.some((p) => cfg.programs.includes(p)) ? 'pool' : 'other' };
}

/** All pool transactions the attacker can list in [from, to] (seconds), oldest first. */
async function poolTxs(source, cfg, from, to) {
  const all = source.all();
  if (all) return all.filter((t) => t.ok && t.programs.some((p) => cfg.programs.includes(p)) && t.time >= from && t.time <= to);
  const out = []; const seen = new Set();
  for (const acct of cfg.listAccounts ?? cfg.programs) {
    const h = await source.history(acct, { cap: cfg.listCap ?? 3000 });
    await source.prefetch?.(h.filter((s) => s.ok && s.time !== null && s.time >= from && s.time <= to).map((s) => s.sig));
    for (const s of h) {
      if (seen.has(s.sig) || !s.ok || s.time === null || s.time < from || s.time > to) continue;
      seen.add(s.sig);
      const t = await source.tx(s.sig);
      if (t) out.push(t);
    }
  }
  return out.sort((a, b) => a.slot - b.slot);
}

export async function buildContext({ viewpoint, side, held, source, cfg }) {
  const anchors = (await Promise.all(held.txs.map((s) => source.tx(s)))).filter(Boolean);
  if (!anchors.length) throw new Error('none of the held transactions could be read');
  const T = Math.max(...anchors.map((t) => t.time));
  const T0 = Math.min(...anchors.map((t) => t.time));
  const W = cfg.windowS ?? 7 * 86_400;
  const anchorSigs = new Set(anchors.map((t) => t.sig));
  // nothing before notBefore can be a party of this pool (the v2 upgrade of 2026-10-04): the listing starts there
  const txs = await poolTxs(source, cfg, Math.max(T0 - W, cfg.notBefore ?? -Infinity), T + W);
  const infra = new Set([...cfg.programs, ...(cfg.infra ?? []), SYSTEM, COMPUTE_BUDGET]);
  const isInfra = (a) => infra.has(a) || SYSVAR.test(a);
  // auto infra: named by the deposits of 3 or more distinct depositors (pool state, trees, queues)
  const deposits = txs.map((t) => ({ t, c: classify(t, cfg) })).filter((x) => x.c.kind === 'deposit');
  const namedBy = new Map();
  for (const { t, c } of deposits) for (const a of namesOf(t)) { if (!namedBy.has(a)) namedBy.set(a, new Set()); namedBy.get(a).add(c.depositor); }
  for (const [a, s] of namedBy) if (s.size >= 3) infra.add(a);
  // self: the viewpoint's own addresses; given: addresses it was handed by design (the payee key a claim link binds)
  const self = new Set([...(held.self ?? []), ...(held.given ?? [])].filter((a) => !isInfra(a)));
  const parties = new Map();
  const ours = new Set(cfg.ours ?? []);
  const add = (addr, t, role, amount = null, data = null) => {
    if (isInfra(addr) || self.has(addr)) return;
    // our own keys are candidates only where they deposited (the bench was a test sender); never as pool actors
    if (ours.has(addr) && !/^deposit/.test(role) && !parties.has(addr)) return;
    if (!parties.has(addr)) parties.set(addr, { addr, events: [] });
    parties.get(addr).events.push({ sig: t.sig, time: t.time, slot: t.slot, role, amount, data });
  };
  const s = side ?? (viewpoint === 'sender' ? 'after' : 'before');
  // a wallet is a system account with no data today; an account that no longer exists is one only if no transaction
  // of the window created it or had it sign besides as fee payer (closed buffers, stages and PDAs are not wallets)
  // a system account loses lamports only in a transaction it signs: one debited without signing is a program's account
  const createdOrSigned = new Set(txs.flatMap((t) => [...t.created.map((c) => c.account), ...t.signers.filter((a) => a !== t.feePayer),
    ...Object.entries(t.deltas ?? {}).filter(([a, v]) => v < 0 && !t.signers.includes(a)).map(([a]) => a)]));
  const walletMemo = new Map();
  const isWallet = async (a) => {
    if (!walletMemo.has(a)) {
      const acct = source.account ? await source.account(a) : undefined;
      walletMemo.set(a, !createdOrSigned.has(a) && (acct ? acct.owner === SYSTEM && !acct.space : true));
    }
    return walletMemo.get(a);
  };
  /** the wallets a pool transaction shows acting besides a depositor: exit recipients (credited lamports, RPC deltas or
   * the local balances; else writable non-signers) and claimants (the payee key of an Ed25519 instruction) */
  const actors = async (t, held) => {
    const out = [];
    const gained = t.deltas ? Object.entries(t.deltas).filter(([, v]) => v > 0).map(([a]) => a) : (t.writable ?? []).filter((a) => !t.signers.includes(a));
    for (const a of gained) if (await isWallet(a)) out.push({ a, role: held ? 'receives-held' : 'receives', amount: t.deltas?.[a] ?? null });
    for (const a of t.edKeys ?? []) out.push({ a, role: held ? 'claims-held' : 'claims', amount: null });
    return out;
  };
  for (const t of txs) {
    const isAnchor = anchorSigs.has(t.sig);
    const c = classify(t, cfg);
    if (s === 'before') {
      // the sender's wallet: a depositor, or a wallet that acted with the pool before the payment
      if (t.time > T || isAnchor) continue;
      if (c.kind === 'deposit') add(c.depositor, t, 'deposit', c.amount, c.data);
      else for (const x of await actors(t, false)) add(x.a, t, x.role, x.amount);
    } else {
      // the receiver's wallet may also be an earlier depositor: kept as a party (timing ignores it, structure does not)
      if (t.time < T0) { if (c.kind === 'deposit' && !isAnchor) add(c.depositor, t, 'deposit-before', c.amount, c.data); continue; }
      if (c.kind === 'deposit') { if (!isAnchor) add(c.depositor, t, 'deposit', c.amount, c.data); continue; }
      // the payee a held transaction pays or binds is public by design (role *-held); later actors are candidates
      for (const x of await actors(t, isAnchor)) add(x.a, t, x.role, x.amount);
    }
  }
  return { isWallet, viewpoint, side: s, held, source, cfg, anchors, T, T0, infra, isInfra, self, parties, txs, hubMin: cfg.hubMin ?? 3 };
}
