# perf-2026-10-10 (lane SPEED): per payment, click -> buffer taken -> tx A confirmed -> landed (worker log) -> seen by the
# wallet, from the client's clickAt/landedSeenAt and the worker's timestamped log (same machine clock). Medians.
import json, re, sys, os, statistics
from datetime import datetime
L, tag = sys.argv[1], sys.argv[2]
ts = lambda s: datetime.fromisoformat(s.replace('Z', '+00:00')[:26] + '+00:00' if 'Z' in s else s).timestamp()
def t(s):
    s = s.rstrip('Z'); main, frac = (s.split('.') + ['0'])[:2]
    return datetime.fromisoformat(main + '+00:00').timestamp() + float('0.' + frac[:6])
ev = []
for line in open(os.path.join(L, f'r-{tag}.worker.log'), encoding='utf-8', errors='replace'):
    m = re.match(r'(\S+) (.*)', line.strip())
    if not m: continue
    at, msg = t(m.group(1)), m.group(2)
    if 'buffer' in msg and 'taken' in msg: ev.append(('taken', at))
    elif msg.startswith('stage: txA'): ev.append(('txA', at))
    elif msg.startswith('landed:'): ev.append(('landed', at))
d = json.load(open(os.path.join(L, f'r-{tag}.json')))
rows = []
for r in d['results']:
    if not r.get('ok'): continue
    c, s = t(r['clickAt']), t(r['landedSeenAt'])
    tk = [a for k, a in ev if k == 'taken' and c <= a <= s]
    ta = [a for k, a in ev if k == 'txA' and c <= a <= s]
    ld = [a for k, a in ev if k == 'landed' and c <= a <= s + 2]
    if not (tk and ta and ld): continue
    rows.append({'click_to_taken': tk[0] - c, 'taken_to_txA_confirmed': ta[0] - tk[0], 'txA_to_landed': ld[0] - ta[0], 'landed_to_seen': s - ld[0], 'taken_to_seen': s - tk[0]})
srt = lambda k: sorted(x[k] for x in rows)
p90 = lambda k: srt(k)[max(0, -(-9 * len(rows) // 10) - 1)]
print(tag, 'n', len(rows), ' '.join(f"{k} {statistics.median([x[k] for x in rows]) * 1000:.0f}" for k in rows[0]), f"| taken_to_seen p90 {p90('taken_to_seen') * 1000:.0f} max {max(srt('taken_to_seen')) * 1000:.0f}")
