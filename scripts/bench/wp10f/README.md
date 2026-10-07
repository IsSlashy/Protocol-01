# WP10f test tooling (not product code)

Devnet and local measurement scripts from the WP10f lane (founder points 75 to 77 and 83). Nothing here ships in the
app or the worker.

- `crowd-live.mts`, `crowd-lib.mts`, `run-crowd.sh`, `start-worker.ps1`, `smoke-sync.mts`, `reconcile.mts`: a test
  crowd that looks real on devnet (funded through faucet hops, one door per depositor, fillers that also pay, send
  links and withdraw) plus the pass-3 flows, journaled and written to a ground-truth folder. Key files are read by path
  and never printed; the RPC key stays in the environment. Devnet only: every entry point checks the genesis hash.
- `measure-exit.mts`: the exit-crowd rule in simulation (`packages/pool-core/test/wp10f.sim.ts`).
- `litesvm-cu.sh`, `litesvm-all.sh`: the redemption CU measurement and the whole litesvm suite on the real programs
  (`P01_CARGO_TARGET` names the deploy builds).
