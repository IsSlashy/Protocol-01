# perf-2026-10-10 (lane SPEED): per configuration, click-to-landing (median, p90 nearest rank, min, max, N, 429) and the
# worker's stage medians from its log. Usage: python summarize.py <logs dir> <tag> [<tag> ...]
import json, re, sys, statistics, os
L = sys.argv[1]
def rank(xs, q): xs = sorted(xs); return xs[max(0, -(-int(q * len(xs) * 1000) // 1000) - 1)]
for tag in sys.argv[2:]:
    d = json.load(open(os.path.join(L, f'r-{tag}.json')))
    ok = [r['ms'] for r in d['results'] if r.get('ok')]
    st = {}
    wl = os.path.join(L, f'r-{tag}.worker.log')
    w429 = None
    if os.path.exists(wl):
        for line in open(wl, encoding='utf-8', errors='replace'):
            m = re.search(r'stage: (\w+) (\d+) ms', line)
            if m: st.setdefault(m.group(1), []).append(int(m.group(2)))
            m = re.search(r'HTTP 429 so far (\d+)', line)
            if m: w429 = int(m.group(1))
    p90 = sorted(ok)[max(0, int(-(-0.9 * len(ok) // 1)) - 1)]
    print(f"{tag:12} N={len(d['results'])} ok={len(ok)} median={statistics.median(ok):.0f} p90={p90} min={min(ok)} max={max(ok)} "
          f"client429={d.get('client429')} worker429={w429} attempts={''.join(str(r.get('attempts', 0)) for r in d['results'])} | "
          + ' '.join(f"{k} {statistics.median(v):.0f}" for k, v in st.items()))
