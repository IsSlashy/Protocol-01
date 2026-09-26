# Benchmark method

This file says how Styx is measured, and it was written **before** the
measurement it describes. The results go in `docs/bench/<date>/<run id>/` (one directory per run: a run refuses a directory that already holds files), next to the
raw logs that produced them. If a result and this method disagree, the result
is wrong, not the method: change the method in its own commit, then measure
again.

Everything here runs on Solana **devnet**. Nothing here is a mainnet figure.

**What this benchmark measures: v1 as deployed today. It is a pre-v2
(pre-WP10) baseline.** The verifier is the deployed program `DGY37k3J…`, the
prover is the shipped blob `241caaab…`, deposits go through the current v3
deposit pool, and spends take the v4 routes. The v2 protocol (a new verifier
program and v5 pools, work package WP10 of the plan) is not deployed. When it
is, it gets its own run and its own manifest; no figure from this baseline
describes v2. Section 1 lists the exact programs and routes, and every run
records them in its `manifest.json`.

The harness is `scripts/bench/run.mts`. Section 9 shows how to replay it with one
command.

**Changes of 2026-09-23 and the runs they apply to.** After the live runs of
the morning of 2026-09-23, this method gained rules on machine health, failed
samples, the state of the tree on each flow's measured path, the SOL balance,
the purchase flow, the rate-limit stall and the probes. Each of them is marked
"from the Gate-1 commit onward": it applies to runs made from the commit tagged
`bench-fix-g1` onward, and to no earlier run. The four runs of 2026-09-23 keep
the text they were judged under; the note at the end of §10 says, for each of
them, what the new rules would have caught.

## 1. What is measured

| flow | where it runs | what one sample is |
|---|---|---|
| `native` | this machine, no network | one proof from the Rust prover (release build), per circuit the blob exports (C0, C1, C3, C6, C7) |
| `wasm-node` | this machine, no network | one proof from the shipped wasm blob in Node, per circuit |
| `wasm-browser` | this machine, no network | one proof from the shipped wasm blob in a browser Web Worker, per circuit |
| `stark-pipeline` | devnet | one fresh proof, then upload, on-chain verification and buffer close, per circuit |
| `deposit` | devnet | one 1 SOL deposit (shield), end to end, through the app's own code |
| `withdrawal` | devnet | one withdrawal of a 1 SOL note on circuit 7, end to end |
| `subscription` | devnet | one subscription paid with a 1 SOL note on circuit 7, end to end |
| `purchase` | devnet + a deployment's API | one note-in exchange: withdraw a note to the till, claim, receive an older note |

**Purchase is switched off in the source (from the Gate-1 commit onward).**
Since close-v1 F70, the note-in exchange is off in
`apps/web/app/api/claim-for-payment/route.ts`: its GET answer carries
`exchange: false`, and its POST answers 403 `EXCHANGE_DISABLED` to a
withdrawal to the till. The one exception is the operator's legacy cutoff: the
POST still sells a note against a withdrawal whose block time is before
`P01_EXCHANGE_LEGACY_CUTOFF` (Unix seconds), when the operator has set it, so
that an exchange made before the switch-off can be settled. The exchange is
therefore off unless that cutoff covers the withdrawal. An operator who sets a
cutoff in the future would still sell notes while GET says `exchange: false`;
the harness and `run.mts` still refuse there, because they require
`exchange === true` (§3). On current deployments this benchmark therefore reports purchase as
**"not measured: switched off (F70)"**, and the harness and `run.mts` refuse
the flow before any spend (§3). Purchase becomes measurable once v2 binds the
submitter in C7. A purchase paid by a plain wallet transfer, if the founder
adds one, is a separately named flow, `buy`, with its own rows; it is never
reported as `purchase`.

The prover under test is the blob shipped in the repository,
`packages/stark-prover/wasm/p01_stark_bg.wasm`: 240,172 bytes, SHA-256
`241caaabb505b44c0d58c06a603cdc4f9ac6b338b93405dabf2048e7ed3a41e9`
(read with `sha256sum` on 2026-09-23). It exports a prover for the five
circuits the product uses, C0, C1, C3, C6 and C7, and the harness measures
those five. The deployed verifier also accepts C2, C4 and C5; no client proves
them and the blob has no export for them.

**Which protocol.** Read from the source tree by `scripts/bench/protocol.mts`
at the start of every run and written to `manifest.json` under `protocol`
(`scripts/bench/protocol.test.mts` pins the values below against the tree):

| | value | read from |
|---|---|---|
| STARK verifier program | `DGY37k3Jt7cbrfNa9rxyLZVcFB7S7A2NqtVpkh9fWQvs` | `packages/stark-prover/src/types.ts` |
| pool program (`zk_shielded`) | `GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c` | `apps/web/lib/privacy/pool/denominatedPool.ts` |
| pool | 1 SOL, SOL, pool `6NUS4E5PhQLxnYca6mCVGs3HcwXcgF1qEZtzm392jrBS`, tree `GGJQwEigkoSk3pzg6eiLtt1cu2kYfCtV5JewNJsMkNdi`, pool version **v3** | same file |
| `deposit` route | `shield_denominated_v3` (v3) | same file |
| `withdrawal` route | `unshield_denominated_stark_v4` (v4) | same file |
| `subscription` route | `subscribe_private_stark_v4` (v4) | `apps/web/lib/privacy/pool/subscribePrivateStarkV4.ts` |
| `purchase` route | `unshield_denominated_stark_v4` (v4, paid to the till) | `denominatedPool.ts` |

A live run also reads, without sending anything, the last deploy slot of the
verifier and of the pool program (their ProgramData accounts), and records
them under `protocol.deploy_slots`. A manifest therefore names the deployment
that was measured, not only its address.

The native and wasm flows prove the same statements. The witnesses are the
ones in `programs/p01_stark_verifier/tests/bench_all_circuits.rs`, copied into
`scripts/bench/witnesses.mts`.

## 2. The machine

Read from the system on 2026-09-22 with `Get-CimInstance` (WMI), the registry
and `powercfg`. Every run reads these values again and writes them to its
`manifest.json`. If they differ from this table, the manifest is right.

| | |
|---|---|
| CPU | Intel Core i9-14900K: 24 cores, 32 threads. WMI's `MaxClockSpeed` field reads 3,200 MHz; it does not report boost clocks. |
| RAM | 2 × 24 GiB DDR5 (G.Skill F5-7200J3646F24G), configured at 7,200 MT/s. Windows sees 51,288,678,400 bytes in total. |
| Motherboard | Gigabyte Z790 AORUS ELITE AX |
| OS | Windows 11 Pro 25H2, build 26200.9457, x64 |
| OS changes | The AtlasOS playbook v0.5.0 is applied (read from the OEM information in the registry). Its power plan, "Atlas Power Scheme", is the active one. |
| Rust | rustc 1.98.1, cargo 1.98.1 |
| Browser | Google Chrome 153.0.8010.53 (read from `chrome.exe` version info) |
| Node | **v26.7.0 is the only version installed.** See the founder fields below. |

The CPU mixes two kinds of cores, and the AtlasOS changes and the power plan
affect scheduling and clocks. That is one reason a figure from this machine is
a figure for this machine only.

**Node 24.** The plan says Node 24, the current LTS line, and this machine has
only Node 26.7.0. On 2026-09-22 the newest 24.x in the npm registry was
24.21.0 (`npm view node@24 version`). There are two ways to run the benchmark
on Node 24:

- install it from <https://nodejs.org/dist/latest-v24.x/> (or with a version
  manager such as `nvm-windows`: `nvm install 24` then `nvm use 24`), then run
  the command in section 9;
- or, without installing it: `npx -y -p node@24 node --import tsx scripts/bench/run.mts ...`.

The harness starts every child process with the same Node binary as the
parent, so a run uses one Node version throughout. `manifest.json` records
which one, and `summary.md` names it. Results from two different Node versions
go in two different tables.

### Machine health (from the Gate-1 commit onward)

The deposit run of 2026-09-23 lost two samples to native-level crashes on a
machine that logged other access violations and corrected machine checks that
morning (§10). Every run therefore also records the machine's health, in
`manifest.json` under `environment.health`, with the verdict under
`machine_health` (`verdict`, `reasons`, `accepted_unhealthy`):

- free physical memory;
- commit headroom (the commit limit minus the committed bytes);
- WHEA-Logger events 18, 19 and 47 in the System log over the last 24 hours
  (18: a fatal hardware error; 19: a corrected hardware error; 47: a
  corrected memory error);
- Application Error events (ID 1000) over the last hour.

A run that is not a dry run and writes under `docs/bench/` refuses to start
when a value that was read shows free physical memory below 8 GB
(8,000,000,000 bytes), a commit headroom below 16 GB, or a WHEA 18 event
logged in the last 24 hours, unless `--accept-unhealthy-machine` is given.
That flag is recorded in the manifest (`machine_health.accepted_unhealthy`)
and printed in `summary.md`. Corrected events (19, 47) are recorded and do
not refuse.

Each threshold is tested only on a value that was read
(`machineHealthVerdict` in `scripts/bench/guards.mts`). A health value that
could not be read (free physical memory, commit headroom, commit limit, the
WHEA counts or the Application Error count left `null`), or a health query
that failed as a whole, is recorded as a warning: `machine_health.verdict` is
`warn` and `machine_health.reasons` says `not read: <fields>` or
`machine health inventory failed: <error>`. Such a value neither refuses the
run nor changes its publishability: a run whose memory or WHEA read failed can
start, and be publishable, without the thresholds above having been checked.
Read `machine_health` before quoting a run. This is separate from the machine
inventory rule below.

The machine inventory above (WMI) is read again once if it fails; a run whose
inventory still fails is not publishable (§5).

During the run the harness also records the free physical memory before each
sample (`free_mem_bytes_before`) and the machine crash events logged while
each flow ran (`machine_crash_events`).

### Founder fields

Two facts only the founder can supply. Until they are filled in, the harness
still runs, but it marks every result **not publishable** and says why: in
each flow's JSON, and in `summary.md`, whose heading then reads
"NOT PUBLISHABLE" with the reason and whose every row is marked `no` (§7).

| field | value | how a run records it |
|---|---|---|
| Node version of the published run | **to be filled in by the founder**: Node 24 as planned, or another version accepted in its place | a run on Node 24 needs nothing; a run on another major needs `--node-accepted <major>` (for example `--node-accepted 26`) |
| RPC provider and plan tier | **to be filled in by the founder** (Helius devnet; which plan) | `--rpc-plan "<provider and tier>"`, required for every live flow |

Both go into `manifest.json` under `founder_fields`.

## 3. Network, RPC and the measurement key

- **Cluster.** Devnet only. Every live flow refuses to run without
  `--cluster devnet`. Before it sends anything, the harness checks that the
  RPC endpoint's genesis hash is devnet's.
- **RPC.** The app's own endpoint, Helius devnet, plan tier in the founder
  fields above. The URL is read from an environment variable (`--rpc-env`), so
  the API key never appears on a command line that is logged or in a file.
  The harness records the host name only, and it redacts `api-key=` and the
  full URL from every log it saves. The public endpoint
  `api.devnet.solana.com` is not used for headline figures. On 2026-09-13 its
  rate limit alone turned a 10 s upload into 60 s and failed faster pacings
  (`docs/BENCHMARK-2026-09-13.md` §2). Measuring it again would measure the
  rate limit.
- **Measurement key.** Every live flow refuses to run without
  `--key <path>`. The key must be:
  - dedicated to this benchmark;
  - a devnet key only;
  - an address this repository has never published;
  - kept outside the repository.

  The harness refuses:
  - the Solana CLI default key (`~/.config/solana/id.json`), which on this
    project is the operator's key;
  - any address listed in `apps/web/lib/privacy/pool/publicPayer.ts`;
  - any key file inside the working tree.

  Every fee payer is public on chain, so the key's address will appear in the
  published signatures. That is why it must not be linked to anything else.
- **Purchase flow.** It calls a deployment's `/api/claim-for-payment` and
  `/api/issue-note`. The harness refuses `protocol-01.dev` and `styx.cash`
  unless `--allow-production-api` is also given. Pass that flag only with the
  founder's go-ahead. The deployment's funder ticket is passed through the
  `P01_FUNDER_TICKET` environment variable and redacted from the logs. Each
  purchase sample takes one note from that deployment's stock, so the stock
  must hold at least N + 1 notes (N samples and the warm-up).

  From the Gate-1 commit onward, the purchase harness and `run.mts` both read
  the deployment's terms (GET `/api/claim-for-payment`) and its note stock
  (GET `/api/issue-note`), and refuse **before any spend** unless the answers
  say all of these: `exchange === true` (any other value, or none, counts as
  off); both routes are configured; the withdrawal floor is the expected one;
  the token and the denomination are the flow's; and `issuableNow` is not
  `false`. Both use the same check (`exchangeRefusal` in
  `apps/web/lib/privacy/pool/liveExchangeGuard.ts`).

  The stock check is made by `run.mts` alone (`purchasePreflight` in
  `scripts/bench/preflight.mts`, which asks for at least N + 1 notes); the
  harness does not check the stock size. That check has two limits:
  `inventorySize` counts the notes the deployment was **configured** with, not
  the ones still unissued, so passing it is necessary but not sufficient; and,
  as the code stands, an answer whose `inventorySize` is absent or not a
  number passes it: only a number below N + 1 refuses.

  `run.mts` makes its checks at the start of the run and again right before
  the flow; the harness makes its own before each sample's spend. Once a
  sample has started, the flow stops
  at the earliest refusal code the server returns (for example
  `EXCHANGE_DISABLED`) and sends nothing more to the till. No SOL is spent on a
  flow the server reports disabled; on the current source the refusal is the
  whole record (§1).

### Funding: how much devnet SOL a run needs

Computed, not measured, by `scripts/bench/funding.mts` from the constants the
app and its harnesses use. `scripts/bench/funding.test.mts` re-reads every one
of those constants from the file it comes from, so a figure here cannot drift
away from the code without a test failing. The harness does not request
airdrops.

What the model rests on, read in the harness sources:

- **Pool identities.** The deposit and withdrawal harnesses derive **the
  same** pool identity: both sign the same derivation message with the key
  (`buildDerivationMessage`, origin `http://localhost:3000`, devnet), and their
  labels (`live-devnet-shield`, `live-devnet-unshield-v4`) do not enter the
  derivation. A withdrawal run made after a deposit run therefore spends the
  deposit run's unspent notes before it deposits any. The subscription harness
  (`live-devnet-subscribe-v4`) and the purchase harness
  (`live-note-in-exchange`) each derive their own identity from a hash of the
  key and their label, so they never spend the deposit flow's notes: each of
  their samples deposits a note of its own before it spends, unless that
  identity still holds an unspent one. A deposit made inside a spend sample is
  timed apart (`shield_leg`) and is not inside the product time.
- A deposit costs the wallet 1,003,475,300 lamports for good (a measured
  devnet deposit: 1,573,486,080 pre-funded, 570,010,780 returned;
  `shieldEphemeral.ts`). It needs the full pre-fund, plus up to 0.04 SOL of
  jitter (`prefundAmount.ts`), free when it starts.
- A spend loses the nullifier record's rent and the fee budget (0.002 +
  0.004 SOL, `subscribeFloat.ts`, counted in full as an upper bound); the proof
  buffer's rent comes back when the buffer is closed.
- A withdrawal pays 0.995 SOL to a payee derived from the key. That SOL can be
  swept back by hand; the table counts it apart, as "sweepable".
- A subscription moves the note's value and the vault's rent (361 bytes,
  counted as about 0.0034 SOL) into a vault that pays a retailer derived from
  the key. They are not lost: once the vault is used up (10 periods of 1,500
  slots, about 42 minutes after the subscription), the retailer collects it
  with `claim_period`, and the retailer's balance is swept back to the key
  (recovery, below). The table counts them as spent, because they come back
  only after the run.
- A purchase gives the note to the deployment's till and receives an older
  note. Whether the next sample reuses the received note is not established,
  so the table takes the worst case: every sample deposits.
- The withdrawal harness asserts a balance above 1.8 SOL before it starts.
- `stark-pipeline` costs 0.000855 SOL of fees per run and circuit
  (`docs/BENCHMARK-2026-09-13.md`, rent recovered), and needs one proof
  buffer's rent free while it runs.

For N = 30 per flow, history cache warm (one uncounted warm-up for each of the
three spend flows, none for the deposit flow), the five circuits on
`stark-pipeline`, purchase in the worst case:

| flow | samples (warm-up included) | SOL spent | minimum starting balance, this flow alone | sweepable by hand |
|---|---|---|---|---|
| `stark-pipeline` | 150 (30 × 5 circuits) | 0.128 | 0.788 | 0 |
| `deposit` | 30 | 30.104 | 30.714 | 0 |
| `withdrawal` | 31 | 31.294 | 32.085 | 30.845 |
| `subscription` | 31 | 31.400 | 32.000 | 0 |
| `purchase` | 31 | 31.294 | 31.898 | 0 |
| **all five flows in one run** | 273 | 124.220 | **124.824** | 30.845 |

The minimum starting balance of a run is the largest value, over its samples,
of (SOL spent by every sample before it) + (SOL that sample needs free when it
starts). It depends on the order the flows run in (section 9).

To see what a given balance allows, which is how N is chosen:

```sh
npx tsx scripts/bench/funding.mts --balance <SOL on the key>
npx tsx scripts/bench/funding.mts --balance <SOL> --n 30 --flows deposit,withdrawal --cache cold
```

It prints the largest N each flow allows on its own, and the largest N all
flows allow together in one run. A dry run (section 9) prints the same table
for the flows it would run, and `--balance` works there too. N below 30 is not
publishable (section 5); with less SOL, the flows run one at a time with the
key refilled in between, each with its own N ≥ 30.

**What comes back after a run (from the Gate-1 commit onward).** The table
above counts the SOL a run spends. Part of it can be recovered after the run
with the repository's own tools, and `funding.mts` prints those amounts under
the table (`recoverablePlan`):

- `deposit`: every note a deposit run leaves in the deposit/withdrawal
  identity is withdrawn to the payee (0.995 SOL per note) by
  `scripts/bench/recover.mts`, and the payee is swept back to the key;
- `withdrawal`: the 0.995 SOL each sample pays to the payee, swept back to the
  key (the "sweepable" column);
- `subscription`: the note's value and the vault's rent, once every vault of
  the run is used up, by `scripts/bench/recover-subscription.mts`;
- `purchase`: nothing. A note withdrawn to a till stays with the deployment's
  operator.

**Measured next to the model.** The model is conservative on purpose, and its
constants are not lowered to the measured values: a lower constant would
weaken the balance check below. Measured on devnet on 2026-09-23, for
comparison only:

| quantity | the model counts | measured on 2026-09-23 |
|---|---|---|
| rent of a 0-byte account | 890,880 lamports (`rentExempt(0)` in `funding.mts`) | 650,240 lamports |
| rent of the 361-byte subscription vault | 3,403,440 lamports, about 0.0034 SOL (`rentExempt(361)`) | 2,484,120 lamports |
| one deposit, as the key sees it | 1,003,475,300 lamports | about 1.0032 SOL (28.088648 SOL for the 28 notes of `run-20260923T051434Z`, the crashed attempts' fees included) |
| one subscription sample, deposit included | the deposit plus the spend budget and the vault's rent | 1,006,661,840 lamports (4,026,647,360 for the 4 samples of the 2026-09-23 smoke run, warm-up included, from the key's balance) |
| one withdrawal of an existing note, paid by the key | the 0.002 + 0.004 SOL spend budget | 1,015,020 lamports |
| balance held by each subscription vault of the smoke run (read on devnet; no vault has been claimed yet) | the note's value and the vault's rent | 1,002,484,120 lamports |
| back per deposit note | a lower, conservative value (`recoverablePlan`) | 0.995 SOL to the payee, less the 1,015,020 lamports of its withdrawal |

No recovery has been made yet, so the net costs below are **projections** from
the measured parts, not measurements. A deposit would cost about 0.009 SOL net
once its note is recovered. A subscription sample would cost about 0.0042 SOL
net once its vault is claimed, if a claim returns the vault's balance less a
5,000-lamport fee; that figure stays a projection until
`recover-subscription.mts` records a real recovery.

**Balance preflight (from the Gate-1 commit onward).** Before a live flow
sends anything, `run.mts` reads the key's balance and refuses to start when it
is below the minimum starting balance of the flows and the N it was given (the
rule of the table above). There is no flag to bypass it. Before each sample it
compares the balance left with what that sample needs, and stops the flow
cleanly before a sample the balance cannot finish, rather than let a sample
die half-way with SOL in a buffer; such a flow records `stopped_early`. The
manifest records `live.balance_before_lamports` and
`live.need_min_start_lamports`, and each sample its `balance_before_lamports`.

**One flow per invocation, recovery in between.** When the key does not cover
every flow at once, the flows run one per invocation of `run.mts` (`--only
deposit`, then `--only subscription`, and so on), with the SOL recovered in
between:

- after a deposit run: `scripts/bench/recover.mts` with no flag reports the
  identity's unspent notes and what a recovery would return, and sends
  nothing; `recover.mts --send` then withdraws them to the payee and sweeps the
  payee back to the key. It never deposits;
- after a subscription run: wait until every vault the run opened is used up
  (about 42 minutes after the last sample; the report mode prints when), then
  `scripts/bench/recover-subscription.mts --send` claims each vault with
  `claim_period` and sweeps the retailer back to the key;
- after a withdrawal run: the payee sweep alone.

The lamports each recovery returned are recorded next to the run they come
from.

## 4. Cold and warm

| flow | cold | warm |
|---|---|---|
| `native` | **Not separated.** | **Not separated.** The harness runs ⌈N/5⌉ processes. Each process proves C0, then C1, and so on to C7, 5 samples per circuit, and discards no warm-up proof. So C0's 5 samples in every process include that process's very first proof; the other circuits run in a process that has already proved. `bench_all_circuits.rs` writes each process's samples sorted, so the first-in-process sample cannot be picked out afterwards. Read the native C0 row with that in mind. |
| `wasm-node` | a **new Node process** per sample. Timed: compile and instantiate the blob (`initStarkWasm`), plus the process's opening proof | one process. Per circuit, one proof is discarded as warm-up, then N proofs are timed |
| `wasm-browser` | a **new Web Worker** per sample. Timed: `new WebAssembly.Module` + `initSync` + the worker's opening proof. The blob download from the local server is recorded as `fetch_ms` and not counted | one worker. One proof is discarded as warm-up, then N proofs are timed |
| `stark-pipeline` | not measured | **warm prover.** One Node process. Before anything is timed, one proof per circuit is made and discarded (`live-timing.ts --warmup-proofs 1`); its time is written apart, as `warmup_prove_ms`, and never enters the samples. Every timed sample then proves a fresh proof and uploads it to a new buffer. The network side has no cache to be cold or warm; the first sample is also the first use of the RPC connection by that process. |
| `deposit` | **Not applicable.** The history cache is read only through `liveWorkerShim.ts`, which the deposit harness does not use, so `--cache` has no effect here and the deposit flow runs no warm-up. | same |
| `withdrawal`, `subscription`, `purchase` | `--cache cold`: an empty pool-history cache for every sample, like a new browser. Guaranteed, not assumed: every run gets a new private directory (never an earlier run's, §7), each cold sample has its own cache file there, and that file is removed before the sample starts (`scripts/bench/guards.mts` `prepareSampleFiles`, pinned by `guards.test.mts`) | `--cache warm` (the default): the history cache left by the previous sample of the same run, like a returning user. It starts empty in the run's new private directory; one warm-up run fills it and is not counted |

On every live product flow, each sample is a new process: the wasm is compiled
again every time. A live flow therefore never benefits from a prover that is
already warm. It is slightly pessimistic for a user who does two things in
the same tab.

Why the cold rows time the opening proof and not only the instantiation: V8
compiles wasm functions lazily, when they are called. Part of the compile cost
is therefore paid inside the opening proof, not inside `initStarkWasm`, and an
`init_ms` on its own would understate what a new user waits for. The same
effect is why `stark-pipeline` discards its warm-up proofs: without them, the
first timed sample of the first circuit would carry compile time that no other
sample carries.

## 5. Sample size and statistics

- **N ≥ 30 per flow, per circuit, per cold/warm mode.** The harness defaults
  to N = 30 (and `--cold-n` to N). It refuses to write under `docs/bench/` a
  run in which any row would have fewer than 30 samples: `--n`, and
  `--cold-n` whenever `wasm-node` or `wasm-browser` runs, since their cold rows
  have `--cold-n` samples (`--n 30 --cold-n 5` with a wasm flow is refused).
  A dry run never writes there at all (`scripts/bench/guards.mts`, pinned by
  `guards.test.mts`): smoke runs go to a scratch directory. Every result file
  carries `publishable: false` and the reasons, and `summary.md` repeats them
  in its heading and marks the flow's rows `no` (`scripts/bench/summary.mts`,
  pinned by `summary.test.mts`), when:
  - fewer than 30 good samples in any of the flow's rows (a failed sample is
    not counted);
  - the run was a dry run;
  - the machine was busy (below);
  - Node is not version 24 and no other version was accepted (`--node-accepted`);
  - on a live flow, the RPC plan tier was not recorded (`--rpc-plan`);
  - from the Gate-1 commit onward, also: the machine inventory failed after
    one retry (§2); a tracked file on the flow's measured path was modified,
    or a file on that path changed during the run (tree rule, below). A
    machine health value that could not be read is not one of these reasons:
    it is recorded as a warning in `machine_health` (§2).

  The probes of §6b never enter this verdict.
- **Machine load.** Before measuring, the harness samples CPU use across all
  logical CPUs for 3 s, and then every 2 s for as long as it runs. If the use
  was above 15 % before the run, or above 15 % on average during a flow, that
  flow's file is marked not publishable and records the load. The harness's
  own prover uses one thread, about 3 % of 32 logical CPUs. Runs are
  sequential: one flow, one circuit, one sample at a time, nothing else
  running.
- **Reported for every row:**
  - n;
  - min;
  - median;
  - p90;
  - max;
  - spread (max − min);
  - max/min.

  The mean is in the JSON, not in the tables.
  - *Median:* for an even n, the mean of the two middle values.
  - *p90:* nearest rank, meaning the ⌈0.9·n⌉-th smallest sample. It is always
    a value that was observed.

  `scripts/bench/stats.test.mts` pins both on known arrays, with even n and
  ties.
- **Failures are counted, not dropped.** A run whose harness did not reach its
  stop marker, or whose test failed, is kept in the JSON and excluded from the
  statistics. The result file says how many there were. Three failures in a
  row stop that flow.
- **Failed samples are classified, never retried (from the Gate-1 commit
  onward).** Each failed sample carries a `failure_class` in its flow's JSON:
  - `native_crash`: the process ended with a Windows error status
    (0xC0000000 and above), kept as `exit_hex` (for example `0xC0000005`, an
    access violation);
  - `worker_crashed`: the test runner lost its worker (for example the
    vitest fork's IPC channel closed);
  - `test_failed`: any other failure: a check or a transaction failed.

  A failed sample is never retried, and never replaced by another draw: a
  flow with failures has that many fewer good samples, the flow's
  `failure_classes` counts them by class, and when the good samples fall
  below 30 the flow's `why_not` names the classes. Three failures in a row
  still stop the flow.
- **Resumed samples.** When a sample dies after it funded a proof buffer, the
  next sample's harness finds that buffer and re-arms it (the harness's resume
  path, which also returns the dead sample's SOL). Such a sample is counted
  like any other, flagged `resumed: true` in the JSON, and the flow's count of
  them (`resumed_counted`) is printed in `summary.md`.
- **Tree state (from the Gate-1 commit onward).** Runs are made from a
  dedicated, clean worktree checked out at a tagged commit, with Node 24.21.0.
  `manifest.json` records the full list of modified tracked files
  (`environment.tree.tracked_files_modified_list`), the lockfile's hash and
  the versions of the packages the flows load. For each flow, the harness
  computes its measured path: the import closure of the harness and of the
  app code it drives, the built `dist` files it loads (for example
  `packages/stark-prover/dist/wasm-loader.mjs`) and the wasm blob. It records
  the SHA-256 of every file on that path at the start, before each sample and
  at the end (`manifest.closure[<flow>]`: `start`, `end`, `modified_on_path`,
  `changed_during_run`; per sample `closure_changed`). A modified tracked file
  on the path, or a file on the path that changes during the run, makes the
  flow not publishable. A modified file on no path is listed and changes no
  verdict.
- **Smoke runs.** N below 30 is a smoke run. It goes to `--out <scratch dir>`
  and never under `docs/bench/`: the harness refuses that, as designed.
- **Crash dumps (optional, off by default).** `--capture-dumps` runs every
  live child under procdump, writing to `--dump-dir <dir>` outside the
  repository, and turns on Node's own diagnostic reports, which go to the
  run's private directory. Both are written only with `--capture-dumps`; a run
  without it writes neither. A dump holds the process's memory, which includes
  the key and the RPC URL. A Node diagnostic report holds the whole process
  environment, which includes the RPC URL with its API key and any key
  variable. Both are therefore handled the same way: written only outside the
  repository (the private directory defaults to `<system temp>/styx-bench-private`,
  §7, and neither `--dump-dir` nor `--private-dir` may point inside the
  repository, never under `docs/bench/`), never committed, and deleted after
  analysis. The manifest records what was captured (`capture`: `node_reports`,
  `procdump`), never the content.

## 6. Exactly what is timed

All clocks are `performance.now()` in the process that does the work. Live
flows use an epoch timestamp with sub-millisecond resolution, printed on every
log line the harness writes (`scripts/bench/flows/stamp.setup.ts`). A time is
always the difference of two stamps from the same process.

**Proving (`native`, `wasm-node`, `wasm-browser`).**
- *Timed:* one call to the prover. In Rust, that is
  `generate_*_compact_proof(..., fresh CSPRNG mask)`. In wasm, it is the
  `generate_*_stark_proof(...)` export returning its JSON string, which is what
  the app's `starkProver.worker.ts` reports as `durationMs`.
- *Not timed:* parsing that JSON, hex decoding, anything on chain.
- *Recorded but kept apart:* `native` also times host verification (parse,
  phase 1, phase 2 on the host, the code the program runs, but not a CU
  figure).

Every sample is a new proof. The mask is drawn from the CSPRNG on every call,
and the harness records a digest of each proof to show the samples differ.

**STARK pipeline (`stark-pipeline`, `live-timing.ts --v1 --warmup-proofs 1`).**
- *Timed:* prove (wasm, Node), then allocate the proof buffer, upload the
  4,096-byte transaction-v1 chunks, verify (phase 1 and 2, merged where the CU
  budget allows) and close the buffer. Each step is sent and waited for at
  `confirmed` commitment.
- *Not timed:* the discarded warm-up proofs (recorded apart), the pool
  instruction that consumes the verified buffer, and any UI.
- Rent is recovered on every run.

**Live product flows.** These drive the web app's own worker handlers through
the harnesses in `apps/web/lib/privacy/pool/live*.test.ts`. The harnesses are
unchanged; `run.mts` only arms them, points them at the key and the RPC, and
reads their log. Every transaction is waited for at `confirmed` commitment,
the level the app's client code waits for.

| flow | start | stop | phases reported | measured, not counted |
|---|---|---|---|---|
| `deposit` | `wallet … SOL` (the balance has been read) | `SHIELD LANDED: <sig>` (the pool instruction confirmed) | identity + prepare, fund the ephemeral, execute | — |
| `withdrawal` | `payee …` (the harness has derived the payee) | `V4 WITHDRAWAL LANDED: <sig>` | prepare, fund the ephemeral, execute | pool scan; a deposit made because no unspent note was found |
| `subscription` | `retailer …` (the vendor has been read from the registry) | `V4 SUBSCRIPTION LANDED: <sig>` | prepare, fund the ephemeral, execute | a deposit made because no unspent note was found |
| `purchase` | the withdrawal's opening progress message (`unshield-prepare:`) | `issue-note -> 200` (the older note has been received) | prepare, fund the ephemeral, withdraw to the till, claim, issue | a deposit made because no unspent note was found |

**The time to fund the ephemeral key is inside every product time.** Of the
2026-09-12 figures (`docs/BENCHMARK-2026-09-13.md` §6c, measured 2026-09-12),
the 18.6 s shield already included it: that row lists "tree read, C6 proof,
fund, buffer, …". The 23.0 s subscription and 20.8 s withdrawal were
"prepare + execute" and left out the funding transaction between the two. That
funding transaction is real, and a user waits for it.

The harnesses fund the ephemeral key **from the wallet directly**. The app can
also fund it through the deployment's relay, which needs the Next server and is
not measured here (see §11).

### 6b. After the live flows: the probes

Once the live flows are done, `run.mts` runs the repository's own on-chain
checkers on every spend the run landed (withdrawal, subscription, and the
purchase's withdrawal to the till). This subsection describes them from the
Gate-1 commit onward; the runs of 2026-09-23 used the earlier text (§10):

```sh
node verify/p01-verify.mjs --spend <sig> --wallet <measurement key address> \
  --max-root-age 0 --since-slot <the run's starting slot> --rpc-env P01_PROBE_RPC \
  --min-interval-ms <ms> --report-json <file>
node verify/p01-crowd.mjs --spends <file of signatures> --rpc-env P01_PROBE_RPC \
  --min-interval-ms <ms> --json <file>
```

`p01-verify.mjs` runs once per spend. `p01-crowd.mjs` runs once per run, after
the last `p01-verify.mjs`: with `--spends`, on a file that lists every
probed spend, one signature per line (`raw/probe-crowd-spends.txt`), when the
run landed at least one spend; otherwise, when the run landed no spend, with
`--pool <pool address>` instead. It never runs both ways in one run. The
probes are run by `scripts/bench/probes.mts`. The run's starting slot is read
(read-only) right after the genesis check and recorded as `live.first_slot` in `manifest.json`; `--since-slot`
then fails unless a v4 spend after that slot was read. A failed gate exits 1,
like a set of verdicts; the report JSON tells the two apart (below). When the
starting slot could not be read, `--since-slot` is left out (the console line
says "--since-slot omitted" in parentheses), `since_slot` is `null` in
`probes.json` and in every report, and no gate result is required.
`P01_PROBE_RPC` is set by `run.mts` from the run's own RPC URL (the variable
named by `--rpc-env`, §3); the probe children run without the rate-limit
observer of §6c, and their own waits are in `rpc` (`backoffMs`).

- **Version-1 transactions.** The v4 spends are version-1 transactions. Both
  tools read them (every `getTransaction` asks for
  `maxSupportedTransactionVersion`); on 2026-09-23 `p01-verify.mjs` could not,
  and exited 2 on every spend.
- **Pacing.** Both tools pace their reads (`--probe-min-interval-ms` on
  `run.mts`, with a default set by the RPC plan tier) and retry a
  rate-limited read a bounded number of times. `p01-crowd.mjs` exits 0 when it
  measured the crowd and 2 when it could not.
- **What is recorded.** `p01-verify.mjs` writes a report JSON: its verdicts by
  class, its RPC counters and `since_slot`, the result of the `--since-slot`
  gate (`null` when the gate was not asked for, `{ slot, newer, total, passed }`
  once it ran, with `passed` `null` when the tool ended in an error before
  the gate could run). `probes.json` carries `probes_status`, each spend's
  verdicts (`results[].verdicts_by_class`), each spend's gate result copied
  from its report (`results[].since_slot`: `{ slot, newer, total, passed }`,
  or `null`), the crowd size k for each spend (`crowd`) and the RPC counters
  (`rpc`). `probes_status` is set from the tools' exit codes, their output
  files and the gate result in each report (`probes.mts`):
  - `tool_failed`: at least one tool exited with a code other than 0 or 1
    (exit 2, when a tool could not read or could not measure, is one such
    code), or did not exit normally;
  - `unread`: a tool exited 0 or 1 but left no JSON (a `p01-verify.mjs`
    report, or `p01-crowd.mjs`'s `--json` file), or `--since-slot` was
    asked for and the report of a spend does not say how the gate came out
    (no `since_slot` result, or `passed` `null`), and no tool failed;
  - `complete`: every tool exited 0 or 1 and left its JSON, and, when the
    gate was asked for, every report carries its gate result;
  - `skipped`: the run landed no spend and has no pool to probe.

  A probe whose class is unread inside a report is counted under that class
  in `verdicts_by_class`; it does not change `probes_status`.

  A failed gate (`passed` is `false`) sets neither `tool_failed` nor
  `unread`, so `probes_status` can read `complete` when the gate failed:
  `complete` says that every tool ran and left its output, not that the
  verdicts measure this run. A failed gate is recorded in three places:
  `results[].since_slot` (`passed: false`); `results[].p01_verify`, which
  then reads "`--since-slot gate FAILED: no v4 spend after slot <N> was read, so these verdicts do not measure this run (exit 1)`"
  in place of the meaning of the exit code; and `summary.md`, whose probes
  line then leads with "`SINCE-SLOT GATE FAILED on <n> of <m> spend(s): no v4 spend after slot <N> was read, so their verdicts do not measure this run`".
  When the gate was asked for, that line also says on how many spends it
  passed (`since-slot <N> passed on <x> of <m>`).

  `summary.md` says **UNREAD** in plain words when `p01-verify.mjs` exited 2
  on a spend (any code other than 0 or 1 is counted there, and the line
  reads "`(exit 2)`"), when `p01-crowd.mjs` exited with a code other than 0 or 1,
  when a `p01-verify.mjs` run left no report JSON, and when the gate was
  asked for and reports carry no gate result
  ("`UNREAD: <n> p01-verify report(s) carry no --since-slot result`").
- **The RPC URL** is passed to both tools as the name of an environment
  variable (`--rpc-env`), never on their command line, so it cannot appear in
  a process list or a saved command. It is also redacted from their output.

Files, in `raw/`: per spend, the log `raw/probe-verify-<flow>-<run>.log.txt`
and the report `raw/probe-verify-<flow>-<run>.json`; once per run, the list
`raw/probe-crowd-spends.txt` (when spends landed), the log
`raw/probe-crowd.log.txt` and the JSON `raw/probe-crowd.json`.
Exit codes, as `probes.json` records them:

| tool | exit | recorded as |
|---|---|---|
| `p01-verify.mjs` | 0 | every probe passed |
| `p01-verify.mjs` | 1 | verdicts recorded: at least one probe is not proven (its class is open, structural or unread; the tool counts an unread probe as a failure on purpose). The classes are read from the tool's report JSON, never from the exit code; an unread class is counted in `verdicts_by_class` and does not change `probes_status`. The funder probes are expected to name the measurement key (below), so exit 1 is **not** read as "a linkage survived". A failed `--since-slot` gate also exits 1: its report's `since_slot` has `passed: false`, copied to `results[].since_slot`, and `results[].p01_verify` names the failed gate in place of "verdicts recorded"; those verdicts do not measure this run |
| `p01-verify.mjs` | 2 | the tool could not read: no verdict for that spend. `probes.json` records "UNREAD: the tool could not read" for it, and `probes_status` is `tool_failed` |
| `p01-verify.mjs` | other, or no normal exit | `tool_failed`; `results[].p01_verify` reads "UNREAD: the tool could not read", as for exit 2 |
| `p01-crowd.mjs` | 0 | the crowd was measured |
| `p01-crowd.mjs` | 2 | the crowd could not be measured: `probes_status` is `tool_failed`, and `summary.md` says **UNREAD** |
| `p01-crowd.mjs` | 1 | not produced by the tool; read like 0: its JSON is read, and a missing JSON makes `probes_status` `unread` |
| `p01-crowd.mjs` | other than 0 or 1 | `tool_failed` (the tool itself exits only 0 or 2) |

`--probes off` skips them and the manifest says so; `--probe-max <k>` probes
the k earliest spends only, and the crowd run then lists those k.

The verdicts are recorded as the tools print them. They are not a privacy
claim of this benchmark, and they never enter the publishability verdict
(§5), for one known reason: the harnesses fund each ephemeral from the
measurement wallet, so the probes that trace who funded a fee payer, or look
for the named wallet (P6, P8, P9 and P11 in `verify/p01-verify.mjs`), are
expected to find the measurement key. That is what this benchmark's funding
path looks like on chain. The relay path, which exists to avoid it, is not
measured here (§11).

**Re-probing an older run.** `scripts/bench/reprobe.mts --run <run dir>` reads
a published run's signatures and manifest and probes its spends again,
read-only, with the tools above. It writes a separate
`<out root>/<run date>/reprobe-<timestamp>/` directory (`--out-root`, by
default `docs/bench` of the checkout, so next to the run) holding
`probes.json`, `raw/` and `REPROBE.json`, and never writes into the run
directory; an output root inside the run directory is refused, and so is a key
whose fingerprint is not the run's measurement key. `--dry-run` prints the plan
and sends nothing. Its results change nothing in that run.

### 6c. The rate-limit stall (from the Gate-1 commit onward)

On the Helius Free plan, a large share of every live time was spent waiting on
rate-limited requests and the client's back-off. The figures of 2026-09-23
below all come from `tmp/bench-live/analyze429.mjs`, run on 2026-09-23 over
the records of the observer added by hand that morning (§10), with the
definition given below. In the three live runs of 2026-09-23 under
`docs/bench`, the stall was:

- `stark-pipeline`: about 79 %, process level: 2,907 s of stall
  (`stall_ms_all_processes` in
  `docs/bench/2026-09-23/run-20260923T032635Z/rpc-429-stall.json`) against
  3,677 s of summed sample time, as `tmp/bench-live/FINAL-REPORT.json` states;
- withdrawal: 63.2 % of the product time of the counted samples
  (`stall_share_of_product_time` 0.6317 in
  `docs/bench/2026-09-23/run-20260923T042841Z/rpc-429-stall.json`);
- deposit: 68.7 % of the product time of the counted samples, 725 s of
  1,056 s (`stall_share_of_product_time` 0.687 in
  `tmp/bench-live/r3-deposit.429.json`; the committed deposit run
  `run-20260923T051434Z` has no `rpc-429-stall.json`).

The two smoke runs of that morning, kept outside `docs/bench`, gave 62.0 %
for subscription, 64 s of 104 s over its 3 counted samples
(`stall_share_of_product_time` 0.6201 in
`tmp/bench-live/r4-subscription.429.json`), and about 40 % for purchase,
136 s of 337 s observed, process level (the purchase entry of
`tmp/bench-live/FINAL-REPORT.json`). The `tmp/bench-live/` files are in the
founder's checkout and are not committed. On 2026-09-23 several clients retried
without printing anything (the `@solana/kit` `sendTransaction` retries in
`packages/stark-prover/scripts/v1-chunks.ts`, and the app's paced fetch), so
the raw logs of those runs cannot show that time. From the Gate-1 commit
onward, `v1-chunks.ts` prints every retry on a 429 (`retry 429 (attempt <n>,
wait <ms> ms)`) and counts them (`retries429`, `retryWaitMs`, written by
`live-timing.ts` as `retries_429` and `retry_wait_ms`). The app's paced fetch
still retries without printing, so the raw logs alone still do not show the
whole stall. The harness records it:

- **The observer.** `scripts/bench/flows/net-observer.mjs` is preloaded
  (`--import`) in every live child process, with its output directory in
  `P01_NET_OBS_DIR`. It wraps `fetch` and records, per request, when it was
  sent and answered, the HTTP status, whether the answer was a rate limit
  (HTTP 429, or an HTTP 200 carrying the JSON-RPC code `-32429`) and whether
  the fetch itself failed. It never changes a request or an answer, and it
  writes no URL, header or body. The record format is the one of the
  2026-09-23 observer: one `<pid>.jsonl` file per process, one line per
  request. The files are kept under `raw/net/`.
- **The definition.** Per process, each rate-limited request opens a stall
  interval, from the moment it was sent to the moment the next request that
  was neither rate limited nor a failed fetch was sent, once the limited one
  had returned (with no such request, the interval closes when the limited
  one returned). It is the request's own round trip plus the client's
  back-off. The intervals are merged within each process, so requests of one
  process waiting in parallel count once.
- **Per sample and per flow.** A sample's stall is each observed process's
  merged intervals, clipped to the sample's product window (from its start
  marker to its stop marker, §6), then summed over every observed process
  whose intervals fall in the window (`rateLimitForWindow` in
  `scripts/bench/net.mts`). It is a sum across processes, not a union: when
  two processes stall at the same moment, both waits count, and a sample's
  stall can then exceed the wall time of its window. This is the definition
  of the 2026-09-23 figures (`tmp/bench-live/analyze429.mjs`), kept so that
  later runs compare with them.
  Each sample records `rate_limit` (`requests`, `limited`, `fetch_errors`,
  `stall_ms`); each flow records `stall`: the median and p90 of the per-sample
  stall and its share of the summed product time. These flow figures cover
  the counted samples only (`flowStallStats` in `scripts/bench/net.mts`
  keeps the samples with `counted` true): the stall of a failed sample is
  left out of them, both from the median and p90 and from the share, whose
  denominator is the product time of the counted samples. The warm-up is
  left out the same way, and for `stark-pipeline` a sample counts here only
  when it succeeded and has a per-sample `rate_limit`. A failed sample still
  records its own `rate_limit` when both of its markers were written (`null`
  otherwise), so its stall can be read in its JSON row. `summary.md` prints
  one row per flow.
- **Recorded, never subtracted.** No figure is published as "product time
  minus stall". The product time stays what a user waited.
- **Limits.** Rate limits answered on the WebSocket are not seen: the
  observer wraps `fetch` only. `stark-pipeline` gets a per-sample stall only
  from runs whose `live-timing.ts` JSON carries sample epochs (written from the
  Gate-1 commit onward); an earlier pipeline run has a process-level figure
  only. The stall figures describe the RPC plan tier (Helius Free, the app's
  public key), not the protocol.

## 7. Where results are stored

`docs/bench/<YYYY-MM-DD>/run-<start time>/`:

| file | content |
|---|---|
| `manifest.json` | machine (WMI), OS build, power plan, Node / rustc / cargo versions, commit, branch, count of modified tracked files, blob size and SHA-256, the `protocol` block of §1 (programs, pool, routes, deploy slots, the pre-v2 baseline label), the founder fields, CPU load before the run, arguments, RPC **host**, key fingerprint (4 + 4 characters), the run's starting slot (`live.first_slot`), start and end times, probe summary, errors. From the Gate-1 commit onward, also: the full list of modified tracked files (`environment.tree.tracked_files_modified_list`), the measured-path hashes per flow (`closure`), the machine health (`environment.health`, `machine_health`, §2), the OS architecture read in a locale-independent way (`environment.machine.os_architecture`), the capture fields (`capture`, §5), `live.balance_before_lamports` and `live.need_min_start_lamports` (§3) |
| `<flow>.json` | every sample in run order, its phases, the summary statistics, the cold/warm mode, `publishable` and the reasons if not. From the Gate-1 commit onward, per sample: `failure_class`, `exit_hex`, `resumed`, `free_mem_bytes_before`, `balance_before_lamports`, `rate_limit`, `closure_changed`; per flow: `failure_classes`, `resumed_counted`, `stall`, `machine_crash_events`, `stopped_early`, and for subscription the `vaults` it opened and the `retailer` |
| `probes.json` | §6b: every spend probed, the tools' exit codes, the log paths; from the Gate-1 commit onward also `probes_status`, the verdicts by class, the crowd per spend and the RPC counters |
| `raw/net/` | from the Gate-1 commit onward: the rate-limit observer's records, one `<pid>.jsonl` per process (§6c) |
| `rpc-429-stall.json` | only in the 2026-09-23 runs `run-20260923T032635Z` and `run-20260923T042841Z`: the rate-limit stall, computed **outside this method** by `tmp/bench-live/analyze429.mjs` from an observer added by hand, with the same definition as §6c (§10) |
| `raw/` | every log as printed, scrubbed as described below (saved as `*.log.txt`, because the repository ignores `*.log`); the Rust bench's own JSON; the browser page's result; the probe logs |
| `signatures.txt` | every transaction signature, in full, by flow and run |
| `summary.md` | the tables, generated from the JSON, headed by the protocol measured, the Node version and the **verdict**: "publishable" only when the run was not a dry run, no flow failed and every flow's JSON says `publishable: true`; otherwise "NOT PUBLISHABLE" and every reason, flow by flow, exactly as the JSON records it. Every row has a `publishable` column (`yes` / `no`). A dry run writes no `summary.md` |

Committed with the results: the directory above and the commit it was measured
on. The published tables quote `summary.md` and nothing else, and only a
`summary.md` whose verdict reads "publishable".

**What every saved log loses first** (`scripts/bench/flows/scrub.mts`, pinned
by `scrub.test.mts` on lines built with the harnesses' own print statements):

- secrets: the RPC URL, `api-key=` values, the funder and relay tickets;
- the claim code, in both lines the purchase harness prints it: the
  `claim-for-payment -> 200 {…"claimCode":"…"…}` response (cut at 200
  characters by the harness, possibly inside the code) and the
  `CLAIM <prefix>...` line. A claim code is a bearer credential for
  `/api/issue-note`;
- the exact claim code, claim proof and sealed note held in the run's private
  record, wherever they appear;
- the `record written to <path>` path, every path inside the private
  directory, and the home directory, whose name is the OS user name;
- every leaf number, in every form the harnesses print one, including the two
  values a failed leaf assertion compares. A leaf given up next to the leaf
  received would link a deposit to the note that came back
  (`apps/web/__tests__/lib/docsNoLeafJoin.test.ts`);
- from the Gate-1 commit onward, also the leaf segment of the worker job ids
  the harnesses print (`job unshield-v4:<pool>:<leaf>:<payee>`): that segment
  is a leaf number too.

The raw logs of the withdrawal run `run-20260923T042841Z` were saved before
that last rule, and all 31 of its `raw/withdrawal-*.log.txt` files show a leaf
number inside a job id (`job unshield-v4:<pool>:<leaf>:<payee>`). That run
directory was committed with those 31 logs, unredacted, in `39b08096`, and
that commit was pushed to `master`; it has no `RESCRUB.json`.
`scripts/bench/rescrub.mts` only redacts raw logs (the run's JSON files stay
byte-identical and no measured value changes) and adds `RESCRUB.json`, the
record of what it changed. It can remove the leaf numbers only from a later
tree, in a later commit. The pushed history keeps them in `39b08096`
whatever a later commit does; purging that history is the founder's call.

The scrub keeps the timestamps, every marker the parser reads, full
signatures and lamport amounts.

Kept out of `docs/bench/` on purpose, in a private directory outside the
repository. Every run makes a **new** one,
`<base>/run-<start time>-<6 random characters>`, where `<base>` is
`--private-dir` or `<system temp>/styx-bench-private`; no run reads another
run's private files, and a run that kept nothing private removes its empty
directory at the end. It holds:

- the live flows' pool-history cache, which is wallet-side state;
- the purchase flow's working record, one per sample. While an exchange runs,
  that record holds the leaf given up, the leaf received, the claim code and
  the claim proof. The harness resumes from `<record>.progress.json` when it
  exists, so a purchase sample whose record or progress file is already there
  is refused rather than resumed, and the file is left in place, never deleted
  (it may hold an unredeemed claim code). A failed sample's record stays in
  the run's private directory for recovery by hand;
- for debugging a failed run, a copy of each log that the scrub changed, with
  secrets removed but nothing else (`raw-unscrubbed/`).

Before a result directory is committed, the leaf-join guard runs over `docs/`:
`npx vitest run __tests__/lib/docsNoLeafJoin.test.ts`, from `apps/web`.

**The benchmark's own records are not private.** `signatures.txt` lists, run
by run, the deposit a flow made and the spend that followed, and the
measurement key funds every ephemeral directly. Anyone can therefore link the
benchmark's own deposits to its own spends. That is test traffic from a key
used for nothing else, published on purpose: a timing claim needs its
signatures. It says nothing about a user's deposits.

One limit of the Rust bench, kept rather than hidden: `bench_all_circuits.rs`
runs 5 samples per process and writes them **sorted**. The harness therefore
runs ⌈N/5⌉ processes and records which process each sample came from. It
cannot tell which sample within a process ran earliest (see §4 for what that
means for C0).

## 8. Reading the results

- A figure is quoted with its n, and at least its median and p90.
- A single run is not a figure.
- A figure from this machine is labelled with this machine.
- A proving time is labelled with where it ran: native, Node or browser.
- A live figure is labelled with its RPC host and its cold/warm mode.
- A figure from this benchmark is labelled a pre-v2 baseline of v1 as
  deployed.

## 9. Replay it

From a clean checkout at the tagged commit (`pnpm install` done):

```sh
# Everything that runs on the machine alone: no key, no network.
npx tsx scripts/bench/run.mts --only local --node-accepted <major, if not Node 24>

# Check the arguments and every gate, print the plan and the SOL it needs,
# send nothing. A dry run writes to <temp>/styx-bench-dry/<date>/ (or --out
# <scratch dir>) and refuses any --out under docs/bench.
export P01_BENCH_RPC='<your devnet RPC URL>'
npx tsx scripts/bench/run.mts --only all --dry-run \
  --key <path to a dedicated devnet keypair, outside the repo> \
  --cluster devnet --rpc-env P01_BENCH_RPC --api-base <deployment URL> \
  --balance <SOL on the key>

# Everything, the live devnet flows and the probes included.
export P01_FUNDER_TICKET='<the deployment funder ticket, purchase flow only>'
npx tsx scripts/bench/run.mts --only all \
  --key <path to a dedicated devnet keypair, outside the repo> \
  --cluster devnet --rpc-env P01_BENCH_RPC --api-base <deployment URL> \
  --rpc-plan '<provider and plan tier>' --node-accepted <major, if not Node 24>
```

Live flows run in this order: `stark-pipeline`, `deposit`, `withdrawal`,
`subscription`, `purchase`, then the probes.

Other options:
- `--only <flows>`: a comma list, or `local`, `live`, `all`.
- `--n`: samples, default 30.
- `--cold-n`: samples per wasm cold row, default N. Below 30 with a wasm flow,
  the run cannot write under `docs/bench/` (§5).
- `--circuits`: a comma list from 0, 1, 3, 6, 7 (default: all five).
- `--cache warm|cold` (withdrawal, subscription and purchase only).
- `--browser <path>|manual`, `--headed`.
- `--out <dir>`: default `docs/bench/<today>/run-<start time>/` (a run refuses a directory that already holds files), or the temp directory for a
  dry run.
- `--private-dir <dir>`: where each run makes its new private directory,
  default `<system temp>/styx-bench-private` (§7).
- `--probes on|off`, `--probe-max <k>`.
- `--balance <SOL>`, `--purchase-reuses-note`: funding table options for a dry
  run.
- From the Gate-1 commit onward: `--probe-min-interval-ms <ms>` (probe pacing,
  §6b); `--accept-unhealthy-machine` (run despite a failed health check,
  recorded, §2); `--capture-dumps` with `--dump-dir <dir>` (optional crash
  dumps, §5). There is no flag that skips the balance preflight (§3).

When the key cannot cover every flow at once, run one flow per invocation
(`--only deposit`, then `--only subscription`, ...) and recover the SOL in
between (§3).

`--browser manual` prints a local URL to open in any browser on the same
machine, for browsers other than Chrome or Edge.

The unit tests of the harness (no network, no key):

```sh
node --test scripts/bench/stats.test.mts scripts/bench/guards.test.mts \
  scripts/bench/funding.test.mts scripts/bench/protocol.test.mts \
  scripts/bench/summary.test.mts \
  scripts/bench/flows/markers.test.mts scripts/bench/flows/scrub.test.mts
```

From the Gate-1 commit onward the suite has more files (health, preflight,
observer, closure, probes, recovery, re-scrub); run all of them with:

```sh
node --import tsx --test --test-concurrency=4 \
  scripts/bench/*.test.mts scripts/bench/flows/*.test.mts
```

**Licence terms for a replay.** Read `LICENSE` at the commit you replay. Work
from the commit that replaced the MIT License with the PolyForm Strict License
1.0.0 onward, which includes this harness, is source-available under that
licence: reading, building, running and verifying it for noncommercial
purposes is permitted, while commercial use, changes to it and redistribution
need a separate licence from Volta Team. Every commit before that one, and
every npm version that was published under the MIT License before 2026-09-22,
stays under the MIT License (`LICENSE-MIT-BEFORE-POLYFORM`). Whether a given
replay is noncommercial is decided by the licence text, not by this document.

## 10. What earlier benchmarks got wrong or left out

From `docs/BENCHMARK-2026-09-02.md`, `docs/BENCHMARK-2026-09-13.md` and the
harness code at commit `beaa87ba`:

1. **Most rows were a single run.** The 09-13 document says so itself. The
   largest sample was n = 5.
2. **`live-timing.ts --runs 5` timed one proof five times.** It proved once
   before the loop and uploaded the same bytes on every run. The "prove"
   component of the five-run table in 09-13 §2b is one measurement repeated.
   Fixed: every run now proves a fresh proof.
3. **The median was the upper middle value.** For an even n, both
   `live-timing.ts` and `bench_all_circuits.rs` printed `sorted[n/2]`. Fixed
   in `live-timing.ts`. The harness computes its own statistics from the raw
   samples.
4. **The funding transaction was left out of two of the three product
   times.** In 09-13 §6c (measured 2026-09-12) the 23.0 s subscription and the
   20.8 s withdrawal were prepare + execute only; the 18.6 s shield did include
   its funding transaction. Harness start-up gaps were left out, correctly,
   but by reading timestamps by hand, not by a written rule.
5. **No raw logs in the repository.** Logs lived in a session scratchpad.
   Signatures were published shortened (`4gWvv8Hq…`).
6. **The machine was a different one and was not always named.** 09-02
   says a laptop (i7-10750H, Node v25.8.0). 09-13 says "Node 26 on the
   session machine". Machine load was never recorded.
7. **Timestamps were 0.1 s resolution, and not in every harness.** The
   deposit harness had none.
8. **Cold and warm were not defined.** The history-cache state changed from
   row to row, and the first proof of a process, which carries wasm compile
   time, was timed like any other.
9. **Mixed keys.** Some 09-13 runs were signed by "the project's devnet key",
   not by a key kept for measurement only.
10. **Never measured in a browser.** Every wasm figure so far is from Node.
    The app's worker comments still say "~100–500 ms" for in-browser proving,
    a figure nobody measured.
11. **Nothing measured the current blob.** The NTT prover (d5583d41, shipped
    in commit `f2189991`) and its 2026-09-23 successor without C2, C4 and C5
    (241caaab) each have an accepted devnet proof recorded in
    `packages/stark-prover/deployed-verifier.json`, and no benchmark.
12. **The protocol measured was not named.** No earlier result recorded the
    pool program, the pool or the route version it ran against.

### Note on the runs of 2026-09-23

Four runs were made on 2026-09-23 under the text of this file as it stood
before the Gate-1 commit: local `run-20260923T031450Z`, `stark-pipeline`
`run-20260923T032635Z` and withdrawal `run-20260923T042841Z`, all three
publishable under that text, and deposit `run-20260923T051434Z`, not
publishable (28 good samples of 30). They keep the text they were judged
under and the verdict it gave. They are not measured again, and their JSON is
not changed. All four run directories were committed in `39b08096` (with the
white paper, on 2026-09-23) and pushed to `master`; the white paper there
quotes the local, `stark-pipeline` and withdrawal runs as publishable. The rules marked "from the Gate-1 commit onward" apply to later
runs only. What those rules would have caught, stated plainly:

1. **Modified tracked files on a measured path.** The withdrawal and deposit
   runs record commit `33b7888f` with 21 modified tracked files:
   another session's uncommitted edits, saved in the working tree before
   either run started. Their manifests record only the count
   (`tracked_files_modified: 21`), not the names. The list below is
   **reconstructed** after the runs, from the tree as it stood later (24
   modified files) and from the files' modification times. The local and `stark-pipeline` runs record `46a8e2b0`
   with one, `apps/mobile/.easignore`, on no measured path; the pipeline
   process had loaded its modules before the other edits were made. It is
   **not** true that none of the 21 was on a measured path:
   - `apps/web/lib/privacy/pool/stark.ts` is on the measured path of the
     withdrawal and the deposit flows (`shieldEphemeral.ts`,
     `unshieldEphemeral.ts`, `subscribeEphemeral.ts` and `denominatedPool.ts`
     import it). Its diff removes the unused constants for circuits 2, 4 and 5
     (`CIRCUIT_BALANCE_PROOF`, `CIRCUIT_CONFIDENTIAL_BALANCE`,
     `CIRCUIT_TRANSFER`) and their re-exports, removes the C4 entry of
     `SINGLE_TX_VERIFY_CU` and rewrites a comment. The C6 and C7 entries are
     unchanged; `SINGLE_TX_VERIFY_CU` is read in one place, by the proof's
     circuit id; the deposit proves C6 and the withdrawal C7. The change does
     not alter what either flow executes, but the file is on the path.
   - `scripts/bench/env.mts` ran in the `run.mts` parent, not in the timed
     child. Its diff only adds the `os_architecture` manifest field.
   - The other 19 are on no measured path: the web app's i18n files (3), its
     docs pages (2), its licences page, its footer, `next.config.mjs` (vitest
     does not load it), 2 page tests, `stark.test.ts`, the extension's
     `stark.ts`, the mobile `.easignore`,
     `packages/stark-prover/deployed-verifier.json`, `package.json`,
     `pnpm-lock.yaml`, and 3 deleted Groth16 tests under `tests/`.
   - That list assumes `pnpm-lock.yaml` was among the modified files at run
     time, rather than any of the three security-levels prose files
     (`tools/security-levels/prose-ledger.tsv`,
     `tools/security-levels/src/prose.rs`,
     `tools/security-levels/tests/prose.rs`), whose last modification is
     after the runs started. `pnpm-lock.yaml`'s is too, and a modification
     time shows only the last edit, so which of these four
     candidates were modified when the runs started cannot be told. All four
     are on no measured path, so the conclusion holds either way.
   - Not recorded, so provable neither way: the content of
     `packages/stark-prover/dist/wasm-loader.mjs` at run time (it was rebuilt
     after the runs, from an unchanged source) and any `node_modules` install
     before the runs.

   Under the tree rule of §5, a run like the withdrawal run would be marked
   not publishable. Its verdict stands under the rule in force when it ran.
   The run is committed and pushed in `39b08096` and quoted there as
   publishable without this note: in `docs/WHITEPAPER.md` §7.2 (the sentence
   that names the runs, and the withdrawal row), in its §1 sentence on the
   withdrawal median, and in `docs/CLAIMS.md` K143. The paper says only that
   the run's tree had 21 modified tracked files, the uncommitted edits of that
   morning, which its manifest records; it does not say that
   `apps/web/lib/privacy/pool/stark.ts` was on the measured path. Whether the
   paper keeps the row and adds this note is the founder's decision.
2. **The rate-limit stall was measured outside the method.** The
   `rpc-429-stall.json` files of the `stark-pipeline` and withdrawal runs come
   from an observer added by hand through `NODE_OPTIONS` and loaded in every
   process of those runs (and of the deposit run), and from
   `tmp/bench-live/analyze429.mjs`. It used the definition that §6c now makes
   part of the method. It recorded times and status codes only and changed no
   request.
3. **Free memory.** Two runs started below the 8 GB threshold of §2: the
   withdrawal run with 7.6 GB of free physical memory (7,632,924,672 bytes in
   its manifest) and the deposit run with 6.4 GB (6,405,554,176 bytes, its
   manifest's `free_memory_bytes`), which bears on the crashes of item 4. The
   local run (21.8 GB) and the `stark-pipeline` run (21.2 GB) started above it.
   That threshold applies to later runs only.
4. **The deposit crashes.** Samples 14 and 15 of the deposit run died at
   native level, both during a rate-limit back-off while uploading the proof:
   one with the vitest fork's IPC channel closed, the other with exit
   `0xC0000005` (an access violation). The cause is undetermined. Causes that
   are not ruled out include:
   - the machine: the same morning it logged other access violations in
     unrelated programs and corrected machine checks (WHEA 19), and the run
     started with 6.4 GB free (item 3);
   - the rate-limit observer added outside the method
     (`tmp/bench-live/obs429.mjs`, item 2), which wraps `fetch` and clones
     every response. It was loaded in both crashed processes, and the report
     of those runs says it cannot be ruled out. §6c now preloads the same code
     (`net-observer.mjs`) in every live child, so a later crash is read with
     that in mind.

   The deposit run's manifest also records `environment.machine` as
   `{"error":"WMI query failed"}`: its machine inventory failed. Under §2 and
   §5, an inventory that still fails after one retry makes a run not
   publishable, so this alone would have kept the deposit run
   `run-20260923T051434Z` from being publishable, and the machine's state
   that morning is not on record in it.

   The resume chain, read from the raw logs, is this. Sample 15 itself re-armed the buffer
   sample 14 left (`Rearming an existing proof buffer` at bench-t
   1790141000565 in `raw/deposit-15.log.txt`), then died; sample 16 re-armed
   the buffer sample 15 left, and it was counted. The harness's resume path
   thus recovered the SOL of both dead samples. Under §5, samples 15 and 16
   would both carry `resumed: true`.
5. **The purchase smoke run.** A smoke run of the purchase flow against
   styx.cash, written to a scratch directory, deposited and withdrew 3 notes
   to the production till before the claim answered 403
   `EXCHANGE_DISABLED`: the harness did not check the deployment's terms
   before it spent. That harness bug is fixed (§3). The 2.985 SOL of those
   withdrawals stayed on the till; no note came back.
6. **The probes were unusable.** `p01-verify.mjs` exited 2 on every spend (it
   could not read version-1 transactions) and `p01-crowd.mjs` exited 1 on the
   rate limit. No probe verdict of those runs exists; a re-probe goes to a
   separate `reprobe-<timestamp>/` directory (§6b).
7. **Leaf numbers in the withdrawal run's pushed logs.** The scrub rule for
   the leaf segment of worker job ids (§7) came after the withdrawal run
   `run-20260923T042841Z`. Its 31 `raw/withdrawal-*.log.txt` files carry a
   leaf number inside a job id, and they were committed unredacted in
   `39b08096` and pushed. `scripts/bench/rescrub.mts` can redact them only
   from a later tree; the pushed history keeps them, and purging it is the
   founder's call (§7).

## 11. What this benchmark does not show

- **v2.** This is a baseline of v1 as deployed. The v2 verifier and the v5
  pools (WP10) are not deployed, and nothing here predicts their times.
- **Mainnet.** Devnet has other validators, other load and other fees. No
  figure here predicts a mainnet latency.
- **Other machines.** Every figure comes from one desktop CPU with 32 threads.
  Phones and laptops are slower. The last phone figure is from 2026-08-03
  (`docs/BENCHMARK-2026-09-02.md`) and is out of date.
- **The relay path.** Deposits and spends are funded from the wallet
  directly. The deployment relay, which keeps the wallet out of the
  transaction, needs the Next server and is not in these flows. For the same
  reason the probes of §6b are recorded, not claimed.
- **The UI.** Rendering, wallet prompts and the user's own clicks are not
  timed.
- **The postMessage boundary.** In the live product flows, the handlers run
  in-process, not across a Web Worker.
- **Where proving time goes inside the prover.** Only a total is timed per
  proof. The split between trace, low-degree extension, commitment and
  grinding is not measured.
- **Cost in SOL.** Fees can be read back from the signatures
  (`apps/web/scripts/txCostReport.mts`), but no figure here reports them. The
  funding table of §3 is computed from constants, not measured; the measured
  costs printed next to it are for comparison, not results of this method.
- **Privacy or soundness.** Timing says nothing about what is hidden or how
  hard a proof is to forge. Security figures come only from
  `docs/SECURITY-LEVELS.md`, each with its regime.
- **Other systems.** The harness measures Styx only. How a comparison with
  other systems is made is section 12.

## 12. Comparing with other systems

The plan compares Styx with Umbra/Arcium (MPC), Zcash, MagicBlock (a TEE) and
NEAR Confidential Intents, on **two axes: time and trust model**. A time
without the trust model it buys is not compared, and no system is ranked on
time alone. These rules apply to every comparison table built from this
benchmark, whatever systems it names.

**Mapping flows.** A competitor figure is set against one of our flows only
when it covers the same span:

| our flow | the competitor step it may be set against | start | stop |
|---|---|---|---|
| `deposit` | moving public funds into the private system (shield, deposit, wrap into a confidential balance) | the client has what it needs and starts the operation | the transaction or step after which the private balance is spendable, at the commitment level the vendor's own client waits for |
| `withdrawal` | moving private funds to a public address (unshield, withdraw) | same | the recipient's public balance is credited |
| `subscription`, `purchase` | a private payment to a merchant, if the system has one | same | the merchant side is credited |
| `native`, `wasm-node`, `wasm-browser` | a proof-generation time alone | the prover call | the proof returned |

- Every off-chain step the competitor needs (an MPC computation, a TEE
  execution, a relayer, an attestation) is inside the span, as our funding
  transaction and proof upload are inside ours.
- A figure that covers less than the span (a proving time, a single
  transaction's confirmation, a network's block time) is compared only with
  our figure for the same part, never with our product time.
- Figures from different networks (devnet, testnet, mainnet) or different
  commitment levels go in separate columns and are not compared directly.
- A figure without its hardware, network or sample count is shown with
  "hardware not stated", "network not stated" or "single figure".

**The trust-model axis.** Every system, Styx included, answers the same six
questions, each answer with a source:

1. **What is hidden, and from whom:** amounts, sender, receiver, the link
   between a deposit and a spend; hidden from the public, from the operator,
   from the vendor.
2. **Whose failure breaks privacy:** for example a threshold of MPC nodes,
   the TEE's hardware vendor or a physical attacker of it, the participants
   of a trusted setup, or no party beyond the chain and the stated
   cryptographic assumptions.
3. **Whose failure breaks funds:** who could forge a spend or finalise an
   unproved state change.
4. **Which cryptographic assumptions, and which of them a quantum computer
   breaks:** discrete log and pairings (for example BN254, Curve25519, P-256)
   against hash-based constructions.
5. **Where the proof or attestation is checked:** inside the chain's own
   program, by an off-chain quorum, or by a vendor attestation service. When a
   source does not say, the answer is "not stated", not a guess.
6. **Whether the enforcing code can be read, and under what terms:**
   published source, source-available, or not published; audited or not.

Styx's own row is held to the same standard: it names the deployed
primitives (v1, not the v2 design) and carries its open findings from
`docs/SECURITY-LEVELS.md`.

**Citation rule.** Every competitor figure or statement carries:

- the URL;
- the date of the page, or "undated" with the date it was read;
- the exact words quoted, re-read on the page before publication;
- one label:
  - "published by the vendor": the vendor, its documentation, its press
    releases, and partners or integrators that ship the product (they are not
    independent);
  - "third-party": an independent source (a paper, an independent
    measurement, an audit), named;
  - "measured by us": only with a harness, raw logs and N ≥ 30, under this
    method;
- and, when a statement is our reading rather than the source's words,
  "inference, not stated by the source".

Measuring a competitor ourselves means sending transactions on its network.
That is a separate decision of the founder and is not part of this harness.
Until it is taken, every competitor time is a cited figure or "not published".
