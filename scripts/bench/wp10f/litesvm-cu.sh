#!/usr/bin/env bash
# Test tooling (WP10f item 4, not product code): the redemption CU measurement on the real programs (litesvm).
# litesvm-cu.sh <out.json>; P01_CARGO_TARGET names the build dir of the deploy builds (WP10d gate builds by default).
set -u
T=${P01_CARGO_TARGET:-/d/Protocol-01-HQ/cargo-target/v2f-wp10d-gate}
export P01_LITESVM_BRIDGE=$T/bridge/release/litesvm-bridge.exe
export P01_ZK_SO=$T/deploy/zk_shielded.so
export P01_VERIFIER_V2_SO=$T/v2deploy/p01_stark_verifier_v2.so
export P01_CPI_CALLER_SO=$T/sbf-cpi/sbpf-solana-solana/release/cpi_caller.so
export P01_WP10F_CU_OUT="$1"
cd "$(dirname "$0")/../../../packages/pool-core" && ../../node_modules/.bin/vitest run -c vitest.litesvm.config.ts test/litesvm/wp10f.cu.test.ts --reporter=verbose
