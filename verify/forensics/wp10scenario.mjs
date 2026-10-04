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
    for (const side of [f.sender, f.receiver]) for (const w of side?.wallets ?? []) owners[w] = side.person;
    const selfPay = f.sender?.person === f.receiver?.person;
    const base = { amount: f.amount ?? null, fee: f.fee ?? 0 };
    cases.push({
      id: f.id,
      receiver: selfPay ? undefined : { txs: f.txs, ...base, self: f.receiver?.wallets ?? [], record: f.receiver?.record ?? null, request: f.receiver?.request ?? null, link: f.receiver?.link ?? null },
      sender: selfPay ? undefined : { txs: [...(f.sender?.txs ?? []), ...f.txs], ...base, self: f.sender?.wallets ?? [], given: f.given ?? [], notes: f.sender?.notes ?? null, request: f.receiver?.request ?? null, link: f.receiver?.link ?? null },
      observer: { txs: f.poolTxs ?? f.txs },
    });
    truthCases[f.id] = { sender: f.sender?.person ?? null, receiver: f.receiver?.person ?? null, kind: f.kind, amount: String(f.amount ?? '') };
  }
  return {
    chain,
    public: { cfg: { programs, depositIx: ['vp_deposit'], infra, windowS: 30 * 86_400, maturityS: 0, timingWindowS: 6 * 3600, hubMin: 3, fundingDepth: 2, directHistoryCap: 1000, listCap: 5000, minIntervalMs: 40, ...cfg } },
    cases, truth: { owners, cases: truthCases },
  };
}
