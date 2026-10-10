#!/usr/bin/env bash
# perf-2026-10-10 (lane SPEED): litesvm vitest files on the programs deployed on devnet (zk_shielded b8 faf954e1,
# verifier v2 0579b241, the v2f-wp10d-gate builds). Usage: lsvm.sh <log> [files...]
LOG=$1; shift
GW='D:\Protocol-01-HQ\cargo-target\v2f-wp10d-gate'
cd /d/Protocol-01-speed/packages/pool-core || exit 1
P01_CPI_CALLER_SO="$GW\\deploy\\cpi_caller.so" P01_LITESVM_BRIDGE="$GW\\bridge\\release\\litesvm-bridge.exe" \
  P01_ZK_SO="$GW\\deploy\\zk_shielded.so" P01_VERIFIER_V2_SO="$GW\\v2deploy\\p01_stark_verifier_v2.so" \
  npx vitest run -c vitest.litesvm.config.ts "$@" > "$LOG" 2>&1
echo "rc=$?"
sed 's/\x1b\[[0-9;]*m//g' "$LOG" | grep -E '^ +(Test Files|Tests) |FAIL|✓|×|AssertionError|Error:' | head -30
