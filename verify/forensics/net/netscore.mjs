/**
 * Founder point 56, SCORER for the fourth viewpoint (the only network module that reads ground truth). Per true flow
 * and party: was the submitter's IP named (by design at Vercel and the worker: our relayer sees the sender's IP,
 * D-V17), was the counterparty's IP named, does the party hold the submitter's own wallet from that same IP, and
 * where the two people rank by timing. A LINK is (a) one party naming both people of a flow, or (b) one party joining
 * a payment or claim link to its SENDER'S WALLET (point 41). An exit or redemption joined to its maker's own wallet is
 * reported apart (it names the receiver's own exit, not the sender).
 *   node verify/forensics/net/netscore.mjs --results <operator-results.json> --truth <net-truth.json> --out <file>
 */
import { readFileSync, writeFileSync } from 'node:fs';

export function scoreNet(results, truth) {
  const ipOf = Object.fromEntries(Object.entries(truth.ipToActor).map(([ip, a]) => [a, ip]));
  const walletsAt = new Map(results.filter((r) => r.ipWallets).map((r) => [r.party, r.ipWallets]));
  const rows = [];
  for (const p of truth.payments) {
    const maker = p.kind === 'exit' || p.kind === 'claim-redeem' ? p.payee : p.payer;
    const other = maker === p.payee ? p.payer : p.payee;
    // a flow's own pool transaction is the first of its ids (the rest name the earlier flows its money came from)
    for (const r of results.filter((x) => x.flow && x.flow.includes(p.ids[0]))) {
      const mip = ipOf[maker]; const oip = ipOf[other];
      const submitterNamed = r.submitterIps.some((x) => x.ip === mip);
      const counterpartyNamed = r.followerIps.some((x) => x.ip === oip) || r.submitterIps.some((x) => x.ip === oip);
      const own = new Set(walletsAt.get(r.party)?.[mip] ?? []);
      const makerWallet = (truth.actors[maker]?.wallets ?? []).some((w) => own.has(w));
      const rk = (list, ip) => { const i = list.findIndex((x) => x.ip === ip); return i < 0 ? null : i + 1; };
      const senderWalletTrace = submitterNamed && makerWallet && (p.kind === 'request' || p.kind === 'claim');
      rows.push({
        payment: p.id, kind: p.kind, party: r.party, maker, other, inCapture: r.inCapture,
        submitterNamed, submitterSet: r.submitterIps.length, counterpartyNamed, followerSet: r.followerIps.length,
        makerWalletAtParty: makerWallet, senderWalletTrace, makerWalletTrace: submitterNamed && makerWallet && !senderWalletTrace,
        timingRankMaker: rk(r.timingSubmitter, mip), timingRankOther: rk(r.timingFollower, oip), ips: r.timingSubmitter.length,
        link: (submitterNamed && counterpartyNamed) || senderWalletTrace,
        evidence: [...r.submitterIps.filter((x) => x.ip === mip).flatMap((x) => x.evidence), ...r.followerIps.filter((x) => x.ip === oip).flatMap((x) => x.evidence)].slice(0, 4),
      });
    }
  }
  return rows;
}

if (process.argv[1]?.endsWith('netscore.mjs')) {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const res = JSON.parse(readFileSync(flag('results'), 'utf8'));
  const truth = JSON.parse(readFileSync(flag('truth'), 'utf8'));
  const rows = scoreNet(res.results, truth);
  writeFileSync(flag('out'), JSON.stringify(rows, null, 1));
  const links = rows.filter((r) => r.link);
  console.log(`network viewpoint: ${rows.length} rows (${truth.payments.length} flows x parties); links ${links.length}${links.length ? ': ' + links.map((l) => `${l.payment}@${l.party}`).join(' ') : ''}; submitter IP named ${rows.filter((r) => r.submitterNamed).map((r) => `${r.payment}@${r.party}`).join(' ') || 'none'}; maker-wallet traces ${rows.filter((r) => r.makerWalletTrace).length}`);
}
