/**
 * The v2 devnet runs of WP10 -> a scenario (what each viewpoint holds, plus the ground truth kept apart), then
 * `split` writes receiver-view, sender-view, observer-view and ground-truth folders. TRUTH BUILDER, not attacker.
 *
 * Input, one JSON object per line (flows.jsonl), as the WP10 harness records each flow it ran:
 *   { id, kind: 'request'|'static'|'claim'|'address'|'exit',
 *     txs: [every signature of the flow], poolTxs?: [the pool transactions only],
 *     amount, fee,
 *     sender:   { person, wallets: [public addresses it owns], txs: [its deposit signatures], notes?: <its vault> },
 *     receiver: { person, wallets: [...], record?: <its vault after sync>, request?: <text>, link?: <claim link> },
 *     given?: [addresses the sender was handed by design: the paid address, the claim key] }
 * Program ids: --programs a,b or the lines of WP10-DEPLOY.md naming zk_shielded and the verifier.
 */
export function programsFromDeploy(text) {
  const ids = [];
  for (const l of text.split(/\r?\n/)) if (/zk_shielded|verifier/i.test(l)) for (const m of l.match(/\b[1-9A-HJ-NP-Za-km-z]{43,44}\b/g) ?? []) ids.push(m);
  return [...new Set(ids)];
}

export function buildWp10Scenario({ flows, programs, infra = [], chain = 'rpc', cfg = {} }) {
  if (!programs.length) throw new Error('no program ids: pass --programs or --deploy');
  const owners = {}; const cases = []; const truthCases = {};
  for (const f of flows) {
    const origin = f.origin ?? null;
    // an exit of funds received earlier pays the exiting person's own fresh wallet (founder point 39): that wallet is theirs
    const alias = origin && f.kind === 'exit' ? f.sender?.person : null;
    for (const side of [f.sender, f.receiver, origin]) for (const w of side?.wallets ?? []) if (!owners[w]) owners[w] = side === f.receiver && alias ? alias : side.person;
    for (const [w, p] of Object.entries(f.owners ?? {})) owners[w] = p;
    const base = { amount: f.amount ?? null, fee: f.fee ?? 0 };
    // derived keys (point 40): the claim key, the exit wallet, any one-time key the flow used: walked both ways, never self
    const derived = [...new Set([...(f.given ?? []), ...(f.derived ?? []), f.receiver?.claimKey, f.sender?.claimKey].filter(Boolean))];
    if (origin || f.kind === 'control') {
      // points 39 and 41: an exit or a claim redemption; the attacker holds its transactions and every key they name,
      // and looks for the ORIGINAL sender of the funds
      cases.push({ id: f.id, receiver: { txs: f.txs, ...base, self: [], derived, record: f.sender?.record ?? f.receiver?.record ?? null }, observer: f.kind === 'control' ? undefined : { txs: f.poolTxs ?? f.txs } });
      truthCases[f.id] = { sender: origin?.person ?? f.sender?.person ?? null, receiver: alias ?? f.receiver?.person ?? f.sender?.person ?? null, kind: f.kind, amount: String(f.amount ?? ''), control: f.control ?? null, origin: !!origin };
      continue;
    }
    const selfPay = f.sender?.person === f.receiver?.person;
    cases.push({
      id: f.id,
      receiver: selfPay ? undefined : { txs: f.txs, ...base, self: f.receiver?.wallets ?? [], derived: f.receiver?.claimKey ? [f.receiver.claimKey] : [], record: f.receiver?.record ?? null, request: f.receiver?.request ?? null, link: f.receiver?.link ?? null },
      sender: selfPay ? undefined : { txs: [...(f.sender?.txs ?? []), ...f.txs], ...base, self: f.sender?.wallets ?? [], given: derived, notes: f.sender?.notes ?? null, request: f.receiver?.request ?? null, link: f.receiver?.link ?? null },
      observer: { txs: f.poolTxs ?? f.txs },
    });
    truthCases[f.id] = { sender: f.sender?.person ?? null, receiver: f.receiver?.person ?? null, kind: f.kind, amount: String(f.amount ?? ''), control: f.control ?? null };
  }
  return {
    chain,
    public: { cfg: { programs, depositIx: ['vp_deposit'], infra, windowS: 30 * 86_400, maturityS: 0, timingWindowS: 6 * 3600, hubMin: 3, fundingDepth: 2, directHistoryCap: 1000, listCap: 5000, minIntervalMs: 40, ...cfg } },
    cases, truth: { owners, cases: truthCases },
  };
}
