<p align="center">
  <img src="docs/assets/banner.png" alt="Styx" width="100%" />
</p>

<h1 align="center">Styx</h1>

<p align="center">
  <strong>Private payments on Solana, with hash-based STARK proofs.</strong><br/>
  <a href="https://styx.cash">Website</a> &middot;
  <a href="https://styx.cash/docs">Docs</a> &middot;
  <a href="https://styx.cash/whitepaper">White paper</a> &middot;
  <a href="https://styx.cash/changelog">Changelog</a> &middot;
  <a href="https://x.com/Styx_PQ">X @Styx_PQ</a>
</p>

**Fixed envelopes on the isolated devnet, 2026-11-29.** A direct V61 payment delivered 1 SOL to a separate Styx wallet. The public withdrawal remains gated at the observed traffic level. Assigning an existing note at deposit still requires atomic settlement before this version can launch on mainnet. [Payment and timing measurements](docs/ENVELOPPES-V1.md) · [Mainnet readiness](docs/PREPARATION-MAINNET-ENVELOPPES.md) · [Launch budget](docs/BUDGET-ENVELOPPES-MAINNET.md)

> **Status (2026-10-07): Styx v2 has run on Solana devnet at styx.cash since 2026-10-07, 10:11 Paris time. Devnet
> only: test SOL, no real funds, no mainnet deployment. Not externally audited.** v1 stays deployed on devnet as the
> fallback and will not go to mainnet. Every figure below names its source and date; the sources are
> [`docs/CHANGELOG-v2.md`](docs/CHANGELOG-v2.md) and [`docs/WHITEPAPER-v2.md`](docs/WHITEPAPER-v2.md), whose claims
> ledger is [`docs/CLAIMS-v2.md`](docs/CLAIMS-v2.md).

## What Styx does

Styx v2 gives you one private balance for SOL on Solana. It pays any amount up to 10 SOL: to a Styx address, to a
payment request, as a payment link that whoever holds it can claim with no wallet, or to an ordinary Solana address.

- **Money enters through public deposits,** in ten sizes from 0.005 to 5 SOL. Each deposit shows its size, its time and
  the wallet that paid it (pool settings, devnet, 2026-10-04).
- **A payment is one pool transaction carrying a proof.** Your browser computes a STARK proof that you own notes worth
  enough; the verifier program `p01_stark_verifier_v2` checks it in full on chain. The chain does not show the amount,
  and the receiver sees what they got, not which deposit or wallet it came from.
- **Your wallet does not sign your payments.** Our relayer signs and pays each pool transaction.
- **A payment to a Styx address** is sealed for its receiver with ML-KEM-768 combined with X25519; every record on
  chain has the same size and shape.
- **No browser request reaches Helius** (since 2026-10-07). The app's payments, reads and deposits go through styx.cash
  as sealed messages (Oblivious HTTP) to our worker: the site sees your IP address and not the content, the worker sees
  the content and not your IP address. Styx runs both, so this split holds only while their logs are never joined.
- **In Tor Browser, an optional second route.** The app recognises Tor Browser and sends every request, sealed as
  above, to our .onion address (a server address that works only through Tor), so neither styx.cash nor the worker
  sees your IP address. Nobody is asked to use Tor. Measured on the real Tor network on 2026-10-14 and 2026-10-15 in a
  Firefox that sent Tor Browser's user agent, not in Tor Browser itself: see the 2026-10-15 entry of
  [`docs/CHANGELOG-v2.md`](docs/CHANGELOG-v2.md).

```
deposit from your wallet (public: size, time, wallet) -> notes in the pool, owned by your private balance
payment: your browser proves (STARK over Poseidon2, no trusted setup)
    -> a sealed request through styx.cash (the OHTTP relay) to our worker (the gateway and relayer)
        -> the relayer submits; p01_stark_verifier_v2 checks the proof on chain
            -> zk_shielded spends the notes and writes sealed records of one size
```

## Try it (devnet)

1. Set your wallet to **devnet** and get free devnet SOL from [faucet.solana.com](https://faucet.solana.com).
2. Open [styx.cash/app](https://styx.cash/app) and connect. The app asks for two signatures: one makes your keys, one
   unlocks the copy of your private balance kept encrypted in this browser. Neither sends a transaction or costs
   anything.
3. **Receive:** share a payment request or your Styx address. **Send:** the app deposits what the payment needs, one
   deposit at a time, then pays. **To my wallet** withdraws to the wallet you connected.
4. When the app reminds you, write down the 24 words: they alone restore the private balance.

Fees (pool settings, devnet, 2026-10-04): a deposit pays 1 % to the Styx treasury plus Solana fees; a payment or a
withdrawal pays 0.00065 SOL from the private balance, and the relayer pays the Solana fees.

Speed (devnet, from [`docs/CHANGELOG-v2.md`](docs/CHANGELOG-v2.md)): 30 payments from a funded balance, 2026-10-06,
median 20.0 s and p90 33.0 s from the click to the landing (before the private route was on); one payment through the
private route, 2026-10-07, 32.5 s; one payment from an empty private balance, one deposit included, 2026-10-07, 134 s;
10 payments from a funded balance through the private route, 2026-10-15, median 9.01 s and p90 10.16 s.

Subscriptions are parked for deeper work (2026-10-07): v2 is send and receive.

## What v2 does not hide

- **Deposits are public:** their size, their time and the wallet that paid.
- **Timing in quiet periods.** Sends leave at once. When few people deposited since your deposit, a receiver who knows
  the amount and the minute could match your payment to your deposit by its time; when few depositors could cover the
  amount, by the amount. The app says so before you send. This is an accepted limit (founder decisions of 2026-10-07),
  not a protection.
- **Your own withdrawals** wait at most about 10 minutes for others to withdraw; when few do, they can still be matched by
  their time. A withdrawal to an ordinary Solana address shows that address and the amount.
- **The sender of a payment link** sees when it is claimed.
- **On devnet, most of the crowd you hide in is our own test wallets.**
- **Through Tor, a new device synced slowly:** 447.8 to 805.7 s for the payer in 3 payments on 2026-10-15 (a Firefox
  with Tor Browser's user agent). The faster sync of 2026-10-17 (ranges of windows) was measured with Tor's delays
  simulated on one computer, not yet on the real Tor network. Tor Browser needs a Solana wallet extension installed in
  it to create your keys.
- **Tor Browser forgets the balance when it quits.** At its default settings, quitting Tor Browser erases what
  styx.cash stored in it; closing only the tab keeps it; New Identity erases it (Tor Browser 15.0.25, tested
  2026-10-17 on Linux, not on Windows). The app then opens a new, empty private balance: keep your 24 words, the only
  way to open your old one again.

The full list is the "Known limits" section of [`docs/CHANGELOG-v2.md`](docs/CHANGELOG-v2.md).

**Post-quantum, scoped.** The proofs are hash-based STARKs (Poseidon2, no elliptic curve in the proof, no trusted
setup). A payment to a Styx address is sealed with ML-KEM-768 combined with X25519. Your own records are hidden under keys
derived from your private balance's random secret, which is drawn on the device and never derived from a wallet
signature; that hiding is computational, resting on the hash function. Solana signatures stay Ed25519: your wallet signs
your deposits, and a quantum computer that breaks Ed25519 takes that wallet. The key that seals the browser's copy of
the balance comes from a wallet signature; the 24 words do not depend on it.

## Security status

v2's evidence is internal: unit, end-to-end and litesvm tests on the real programs, targeted mutation runs, and three
internal attack passes on the live devnet traffic. The third (2026-10-07; 1,222 pool transactions, 64 scored cases,
four viewpoints, three attackers) found no structural or record link between a payer and a payee; every right guess
came from the accepted timing and amount limits above, or from a tie through Helius closed the same day. Two fixes made
after it, one deposit shape and one size for sealed requests, are in production with their live checks pending. **There
has been no external audit.** Before any mainnet launch: an external review, an attack test on the new record format,
and a pass that trims the programs' size and launch cost. The design (security profile R: Poseidon2, a four-element
fingerprint, verifier challenges from a cubic extension field) and its figures are in
[`docs/WHITEPAPER-v2.md`](docs/WHITEPAPER-v2.md).

## Architecture

**Programs on devnet:**

| Program | Devnet id | Role |
|---|---|---|
| `zk_shielded` | `GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c` | the pool: v2 deposits, payments, claims and the move of v1 notes; it still holds the v1 pools. Upgraded for v2 on 2026-10-04, last on 2026-10-06 |
| `p01_stark_verifier_v2` | `DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN` | the v2 verifier. Deployed 2026-10-04, last upgraded 2026-10-06 |
| `p01_stark_verifier` | `DGY37k3Jt7cbrfNa9rxyLZVcFB7S7A2NqtVpkh9fWQvs` | the v1 verifier (eight v1 circuits) |
| `p01_registry` | `QaQwpvBi1EQpevNE21D2oNBHFsLtoLwa7aXH26zRhQB` | v1 merchant services and stealth meta-addresses |
| `p01_relayer` | `2okhzLVr6FEq5jP19KT6VurcSutx2zE4RhkRamrk5WpW` | deployed, not operated |

**Off chain:** the web app at styx.cash (Vercel) is the Oblivious HTTP relay and the read proxy; the worker on Railway
(`ops/styx-v2-ticker`, code in `packages/pool-core/src/server`) is the gateway, the relayer, the checkpoint crank and the
mirror of the pool's public windows.

```
Protocol-01/
├── apps/web/                  Next.js app at styx.cash (the live client; v2 behind NEXT_PUBLIC_STYX_V2=1)
├── packages/
│   ├── pool-core/             the v2 core: wallet, plug-and-play API, prover client, chain, transports, worker (unpublished)
│   ├── pay-core/              internal, v1 stealth adapters of the web app (unpublished)
│   ├── stark-prover/          the v1 prover (v1 only)
│   ├── merchant-sdk/ auth-sdk/  v1 only (see each README); merchant-sdk frozen until v2 subscriptions
│   └── rpc-config/            Solana RPC failover helper
├── v2/                        the v2 Rust workspace: Poseidon2, the extension-field transcript, the v2 circuit and its WASM
├── programs/                  the Anchor programs above
├── stark/                     the v1 Rust prover and its eight AIRs
├── ops/styx-v2-ticker/        the worker's build and Railway settings
└── tools/, verify/            the soundness-figure generator and chain probes
```

Each package README says whether it is current, v1 only or legacy, and what is on npm (checked 2026-10-07).

## For partners: the private balance in two calls

`@protocol-01/pool-core/easy` opens a private balance with one wallet signature and no setup step. It is not published
on npm: partners use it from this repository. Full API and what to tell your users:
[`packages/pool-core/README.md`](packages/pool-core/README.md).

```ts
import { unlockMessage, localKeyFromSignature, openPrivateBalance } from '@protocol-01/pool-core/easy';

const msg = new TextEncoder().encode(unlockMessage({ domain: 'your.app', address }));
const localKey = localKeyFromSignature(await wallet.signMessage(msg), address);
const pb = await openPrivateBalance({ deps, storage, windows, localKey });

const { text } = await pb.wallet.createRequest({ amountLamports: 50_000_000n });   // receive 0.05 SOL
const plan = pb.wallet.planPayment({ to: { kind: 'request', text: theirRequest }, amountLamports: 20_000_000n });
await pb.wallet.send(await pb.wallet.prepare(plan));                                // pay 0.02 SOL
```

Any partner integration raises questions this repository does not answer: whether running or embedding a payment
relay, a custodial-looking flow or a merchant service needs a licence or registration where the partner operates, and
what the partner must disclose to its users. Those are for counsel.

## v1, the devnet fallback

v1 moved fixed notes of 0.1, 1 or 10 SOL (earlier 1 SOL only) through the same `zk_shielded` program and the v1 verifier.
It stays on devnet as the fallback: v1 notes you hold count in your v2 balance and move into v2 when a send needs them.
Notes of the closed 100, 500 and 1,000 SOL pools cannot move. v1 will not go to mainnet. Its internal, AI-assisted
audit reported 79 confirmed findings, one critical; its full leak list is [`docs/LEAK-LEDGER.md`](docs/LEAK-LEDGER.md)
(in French), its paper [`docs/WHITEPAPER.md`](docs/WHITEPAPER.md).

A v1 subscription pays the retailer named when the vault was created. No instruction reads the registry, so a
merchant must check a vault against its registry entry off chain (the merchant SDK does). There is no cancel and no
refund: a vault's money can only go to that retailer.

| Limit | In plain words | Details |
|---|---|---|
| Double-spend | **One v1 deposit can be withdrawn twice.** Protection against it is not guaranteed in v1: a note's fingerprint is one field element, so a birthday search of about 2^32 Poseidon evaluations (generic collision bound, classical) finds two notes with the same fingerprint. Addressed by design in v2 (a four-element fingerprint). | ledger F2, audit F03 (critical); [`docs/SECURITY-LEVELS.md`](docs/SECURITY-LEVELS.md), "Hash-collision lines" |
| Forgery floor | v1 draws the verifier's challenges from the base field (about 2^64 values); v2 draws them from a cubic extension field. | audit F52 (high); [`docs/SECURITY-LEVELS.md`](docs/SECURITY-LEVELS.md) |
| The issuer | The v1 deployment derives every note it hands out from its own seed, so it can tell which note is yours. | [`docs/LEAK-LEDGER.md`](docs/LEAK-LEDGER.md), D5 |

### zkSPL: removed

The confidential-SPL program `p01_zkspl` was not deployed on devnet, and it was deleted from the repository on
2026-09-23. `@protocol-01/zkspl-sdk` 0.1.3 stays on npm and describes a design the program never enforced: the
`prove_balance` threshold was not enforced, and neither was conservation on `withdraw`, so a holder could have withdrawn
any amount the vault held (audit F46). Do not use it.

## Developers

**Prerequisites:** Node.js 24 (`.node-version`), pnpm 9.15.9 (`packageManager`), Rust stable, Anchor 0.32.1 and Solana
CLI 3.1.9 for the programs (`Anchor.toml`).

```bash
pnpm install

# the web app with v2 on (it needs a worker, below)
cd apps/web && NEXT_PUBLIC_STYX_V2=1 npx next dev

# tests
cd apps/web && npx vitest run && npx vitest run -c vitest.ui.config.ts && npx vitest run -c vitest.pool.config.mts
cd packages/pool-core && npx vitest run && npx vitest run -c vitest.timing.config.ts && npx vitest run -c vitest.litesvm.config.ts

# a production build with v2 on
cd apps/web && NEXT_PUBLIC_STYX_V2=1 npx next build
```

**Running v2 locally on devnet** takes a worker and the web app pointed at it:

- The worker: `npx tsx packages/pool-core/src/server/main.ts`, with a devnet relayer keypair you fund
  (`P01_V2_RELAYER_KEYPAIR_FILE`), `P01_V2_RPC_URLS`, `P01_V2_FIRST_SLOT=507493399`, `P01_V2_EPOCH_SLOTS=750`,
  `P01_V2_ALT=AUzwyFpMXPqhYjtN9LjVcGN6oLWZg8MPrbqF5SQ2Akbq`, `P01_V2_STATE_DIR`, `P01_V2_LISTEN=127.0.0.1:<port>`, and a
  `P01_V2_POW_SECRET` (64 hex) shared with the web app. Every variable and its default is in the header of
  `packages/pool-core/src/server/main.ts`.
- The web app: `NEXT_PUBLIC_STYX_V2=1`, `P01_V2_WORKER_URL=http://127.0.0.1:<port>`, the same `P01_V2_POW_SECRET`,
  `P01_V2_RPC_URLS`, `P01_V2_FIRST_SLOT`, `P01_V2_EPOCH_SLOTS`, `P01_V2_ALT`, `P01_V2_ERA=0` and `NEXT_PUBLIC_P01_V2_ERA=0`.
  Without the OHTTP key variables the app uses the plain route and says so before each send.
- `scripts/bench/wp10d/worker.sh` and `scripts/bench/wp10d/web.sh` are the recipes we use on our own machine (their paths
  are ours; read them before running).

Security reports: [`SECURITY.md`](SECURITY.md). Past corrections and events: [`docs/HISTORY.md`](docs/HISTORY.md).

## License

Copyright &copy; 2025-2026 Volta Team. The repository has been private since 2026-10-02. The code
is licensed under the [PolyForm Strict License 1.0.0](./LICENSE): reading, building, running and auditing it for
noncommercial purposes. Commercial use, production deployment, changes, derivative works and redistribution need a
written license from Volta Team: [styx.cash/licenses](https://styx.cash/licenses), legal@protocol-01.com.

What was published under MIT stays MIT: every commit of this repository before the relicensing commit, and every
`@protocol-01` npm version published before 2026-09-22, are available under the MIT License
([`LICENSE-MIT-BEFORE-POLYFORM`](./LICENSE-MIT-BEFORE-POLYFORM)). That grant is not withdrawn.
