// WP10d: live/truth.json -> flows lines in the forensics contract (coord/forensics-wp10-records.md). Public data only.
const fs = require('fs');
const [, , truthFile, out] = process.argv;
const t = JSON.parse(fs.readFileSync(truthFile, 'utf8'));
const amounts = { 'wp10d-pay-P-R1': '40000000', 'wp10d-pay-P-R2': '18000000', 'wp10d-link-R1-C': '20000000', 'wp10d-redeem-C': '20000000', 'wp10d-exit-R2-X2': '10000000', 'wp10d-exit-C-X3': '10000000', 'wp10d-exit-R1-X1': '10000000' };
const sigs = (ids) => ids.filter((x) => /^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(x));
const lines = t.payments.map((p) => JSON.stringify({
  id: p.id, kind: p.kind, txs: sigs(p.ids), poolTxs: sigs(p.ids).slice(0, 1), amount: amounts[p.id], fee: '650000', at: new Date(p.landedAt).toISOString(),
  sender: { person: p.payer, wallets: p.payer_ids.filter((x) => x.length <= 44), txs: p.payer_ids.filter((x) => x.length > 44) },
  receiver: { person: p.payee, wallets: p.payee_ids },
  given: p.kind === 'exit' ? p.payee_ids.slice(-1) : p.kind.startsWith('claim') ? [p.payee_ids[0]] : [],
  note: 'WP10d live, browser wallet path; P funded by the bench (test setup: bench common funder)',
}));
fs.writeFileSync(out, lines.join('\n') + '\n');
console.log(`flows ${lines.length}`);
