#!/usr/bin/env bash
# perf-2026-10-10 (lane SPEED): the 1-CPU pair, one worker at a time (same key and buffers): before then after,
# each warmed by one payment first (its replica load at start is not in the measured set).
set -u
P=/d/Protocol-01-speed/scripts/bench/perf
PLAN='D:\Protocol-01-runs\perf-2026-10-10\logs\speed\b03-plan.json'
ids() { python -c "import json;print(','.join(json.load(open(r'$PLAN'))['$1']))"; }
for cfg in before after; do
  img=styx-speed-ticker:$cfg; [ $cfg = after ] && img=styx-speed-ticker:after2
  warm=S50; [ $cfg = after ] && warm=S51
  docker rm -f speed-w-before speed-w-after speed-w-dbg >/dev/null 2>&1
  bash $P/dockerWorker.sh $img 1 8791 speed-w-$cfg-1 >/dev/null
  timeout 300 bash -c "until docker logs speed-w-$cfg-1 2>&1 | grep -qE 'listening|ticker:'; do sleep 2; done"
  bash $P/run.sh warm-$cfg-1 8791 speed-w-$cfg-1 $warm
  bash $P/run.sh $cfg-1 8791 speed-w-$cfg-1 "$(ids $cfg-1)"
  docker rm -f speed-w-$cfg-1 >/dev/null 2>&1
done
