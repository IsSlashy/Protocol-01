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

> **Status (2026-11-30): styx.cash runs V1 fixed envelopes on Solana devnet, public since 2026-11-29. Styx v2, the
> any-amount balance, is parked. Devnet only: test SOL, no real funds, no mainnet deployment. Not externally
> audited.** In this file "V1" means the fixed envelopes built on 2026-11-29; "the original v1 pool" means the older
> denominated pool described near the end, a different thing. Every figure below names its source and date. The V1
> sources are this repository, the founder's decision log (D72, D73, D75 and D78, 2026-11-30), the receiver simulation of
> 2026-11-27 and two internal audits of 2026-11-30, one on privacy and one on what is deployed: internal logs, not yet
> published, available to reviewers on request. The v2 sources are [`docs/CHANGELOG-v2.md`](docs/CHANGELOG-v2.md) and
> [`docs/WHITEPAPER-v2.md`](docs/WHITEPAPER-v2.md), whose claims ledger is [`docs/CLAIMS-v2.md`](docs/CLAIMS-v2.md).

## V1 fixed envelopes, and v2 parked

**v2 is parked.** For security reasons and constraints, we park v2 so that V1 is available and keeps its promise
(founder decision D73, 2026-11-30). It is parked in these documents only. Nothing is switched off: the v2 app stays
open at [styx.cash/app?wallet=classic](https://styx.cash/app?wallet=classic) and `/app?wallet=words-classic` for
balances already in it, and its two devnet programs are unchanged by the envelope work (routes and programs read on
2026-11-30, deployment audit). The reasons are the founder's words; this file does not add others. What v2 does not
hide is listed in its own section below.

**The promise, and where V1 stands on it.** Styx's principal goal is that a receiver can never link a payment to the
person who sent it. What V1 keeps today: the payer's wallet address never appears in a payment. Our relay signs and
pays the payment transaction, and the record the receiver opens has no field for the payer: a version, the amount, the
index of the receiver's own key, two random values and 51 zero bytes
([`staticAddr.ts`](packages/pool-core/envelope-runtime/src/staticAddr.ts)). The receiver sees a payment from the pool.
Both envelope payments made on devnet so far were signed and paid by the relay, with no public payout (on-chain read,
2026-11-30, deployment audit). What V1 does not hide yet: **a payment made right after adding money can be matched to
its deposit by its timing.** A freshly added envelope is sent at once, with no hold (founder decision D72,
2026-11-30). In our receiver simulation, a receiver who sees every deposit is right 99.89 % of the time at 1.43
deposits a day able to pay the amount (study run2-hold-adaptive, table T1, row "no hold", runs of 2026-11-27, file
written 2026-11-28; a simulation, not a measurement). For envelopes only deposits of the same value count, so the real
crowd is smaller still (privacy audit, 2026-11-30, Q1 a). The one devnet test payment, on 2026-11-29, left 140 s after
the only envelope deposit before it: reading the chain was enough to link the two (on-chain read, 2026-11-30).

## What V1 fixed envelopes do

- **Envelopes of fixed values:** 1, 2, 3 and 4 SOL, then 5 to 100 SOL in steps of 5, 24 values in all
  ([`fixedEnvelope.ts`](packages/pool-core/envelope-runtime/src/fixedEnvelope.ts)).
- **Money enters through public deposits** at nine doors: 1, 2, 3, 4, 5, 10, 20, 50 and 100 SOL (same file; the
  devnet pool settings list the same nine, read 2026-11-30). Each deposit shows its door, its time and the wallet that
  signed it.
- **A payment spends one envelope.** Your browser computes a STARK proof, with no trusted setup; the envelope verifier
  checks it on chain; our relay signs, pays and submits the transaction. It goes to a Styx address, sealed for its
  receiver with ML-KEM-768 combined with X25519, or out as a claim link. A withdrawal to an ordinary Solana address is
  public: that address and the amount are on chain.
- **Two ways in:** Connect Phantom (`/app?wallet=phantom`), or a standalone Styx wallet restored by 24 words
  (`/app?wallet=styx`). [styx.cash/enveloppes](https://styx.cash/enveloppes) shows the devnet test payment.
- **Fees** (devnet pool settings read 2026-11-30, deployment audit; the site's table is a snapshot dated
  29 Nov 2026 that matches them): a deposit fee of 1 % to the Styx treasury; 0.00065 SOL set aside in each envelope
  for its send; 0.000000469 SOL to the pool's fee pot; plus Solana network fees. A 1 SOL envelope costs 1.010650469 SOL
  before network fees. The pool holds at most 1,000 SOL (its configured cap).
- **Speed:** one instrumented devnet run on 2026-11-29, before later optimisations, funded from a test key and not
  from a Phantom session: about 2 min 10 s from the deposit's block to a spendable note; 7.20 s from the send to
  settlement detected and 2 min 55.50 s from the send to funds available to the recipient, both read on the test
  bench's clock (trial record `ENVELOPPES-V1.md` at trial commit 3f9db78c, not on master). No other end-to-end figure
  exists yet.

```
deposit at a public door (public: door, time, wallet) -> one envelope note in the V1 pool
payment: your browser proves (STARK, no trusted setup)
    -> a sealed request through styx.cash (/envelope-service, the OHTTP relay) to our V1 relay on Railway
        -> the relay signs, pays and submits; the V1 verifier checks the proof on chain
            -> the V1 pool spends the note and writes a sealed record for the receiver
```

## What V1 does not hide

- **Timing right after a deposit.** A payment made right after adding money can be matched to its deposit by its
  timing: 99.89 % right in the simulation above (2026-11-27). This is an accepted limit (founder decision D72,
  2026-11-30), not a protection. The hold that would space such payments exists on a work branch and is not in V1.
- **A small crowd per value.** Only deposits of the same value hide a payment of that value. With an even split over
  the nine doors (an assumption), 1.43 deposits a day is 0.159 a day per door (arithmetic, privacy audit, 2026-11-30).
  On devnet the V1 pool saw 6 deposits from 2 payers, all our own test wallets, and 2 payments between
  2026-11-29 01:55Z and 2026-11-30 12:27Z (on-chain read, deployment audit).
- **Deposits are public:** the door, the time and the wallet that signed. Your wallet app (Phantom) also sees your IP
  address, your wallet and your deposit.
- **One operator runs both halves of the private route.** Requests go sealed (Oblivious HTTP) through styx.cash, which
  sees your IP address and not the content, to our relay on Railway, which sees the content and not your IP address.
  Styx runs both, so this split holds only while their logs are never joined; with sends leaving at once, the times of
  your deposit and payment requests can pair them. Whether Vercel's or Railway's platform logs keep client IP
  addresses and request times, and for how long, has not been checked (privacy audit, 2026-11-30, F4).
- **A warning, not a stop.** When few people use the pool, a payment inside the pool shows one line and leaves anyway
  ([`core.ts`](packages/pool-core/envelope-runtime/src/wallet/core.ts), lines 614 to 627). Only a withdrawal to a
  public address can be paused by the privacy check.
- **Tor Browser:** when the app recognises Tor Browser and reaches our .onion address, the envelope wallet sends its
  chain reads, its deposits and its payments there, sealed as on the private route, as v2 does
  ([`ohttpRoute.ts`](apps/web/envelope-runtime/lib/v2/live/ohttpRoute.ts), `envelopeRoutes`); the onion gateway
  forwards the four envelope service paths ([`nginx.conf`](ops/styx-tor-gateway/nginx.conf)), so it needs the gateway
  of 2026-12-03 deployed (the one deployed 2026-10-10 forwards `/api/v2/` only). Tested on 2026-12-03 in the web test
  suite and against the gateway's configuration run locally
  ([`test-routes.sh`](ops/styx-tor-gateway/test/test-routes.sh)), not yet in Tor Browser itself or on the real Tor
  network. Neither Tor nor the private route protects every payment.
- **A received envelope cannot move on its own yet.** Today a recipient cannot send on or withdraw a received
  envelope without other private funds or other withdrawals: it carries no fee for its next move, and a withdrawal
  waits for others (code review tests of 2026-11-30, on a simulated pool). A fix is decided and not live yet: each
  envelope deposit will prepay the recipient's next move, and the withdrawal check will count withdrawals of the
  same amount (founder decision D75, 2026-11-30).
- **Devnet only, no external audit.** One hot key is both the upgrade authority of the two V1
  programs and the pool's configuration authority, and the deployed program bytes match local build files but no
  record ties them to a commit (deployment audit, 2026-11-30).

The open items are also rows of [`docs/LEAK-LEDGER.md`](docs/LEAK-LEDGER.md) (in French).

## Try V1 (devnet)

1. Set your wallet to **devnet** and get free devnet SOL from [faucet.solana.com](https://faucet.solana.com).
2. Open [styx.cash/app](https://styx.cash/app) and choose Connect Phantom or Use the Styx wallet.
3. Choose an envelope value and add money: one public deposit at a door. The envelope can be spent once the pool's
   next checkpoint includes it (about 2 min 10 s in the run of 2026-11-29).
4. Read "What V1 does not hide" before you send: a payment made right after the deposit can be matched to it by its
   timing.

## Styx v2, parked since 2026-11-30

Styx v2 gives you one private balance for SOL on Solana. It pays any amount up to 10 SOL: to a Styx address, to a
payment request, as a payment link that whoever holds it can claim with no wallet, or to an ordinary Solana address.
It has run on devnet since 2026-10-07 and stays open for balances already in it.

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

### Using v2 for a balance already in it (devnet)

1. Set your wallet to **devnet**.
2. Open [styx.cash/app?wallet=classic](https://styx.cash/app?wallet=classic), or `/app?wallet=words-classic` for a
   balance opened with words, and connect. The app asks for two signatures: one makes your keys, one unlocks the copy
   of your private balance kept encrypted in this browser. Neither sends a transaction or costs anything.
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

### What v2 does not hide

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

**V1 fixed envelopes.** There has been no external audit. Two internal reviews read V1 on 2026-11-30, one on privacy
and one on what is deployed (internal logs, available to reviewers on request). The privacy review's bottom line: at
devnet traffic, a receiver who reads the chain can name the payer's wallet for nearly every payment sent right after
its deposit, which is the timing limit above (D72). Their open findings are listed under "What V1 does not hide" and in
[`docs/LEAK-LEDGER.md`](docs/LEAK-LEDGER.md); the ones being fixed now are added when the fixes land. Mainnet is for V1
fixed envelopes (founder decision D78, 2026-11-30): no date is set, and this file promises none.

**v2 (parked).** v2's evidence is internal: unit, end-to-end and litesvm tests on the real programs, targeted mutation runs, and three
internal attack passes on the live devnet traffic. The third (2026-10-07; 1,222 pool transactions, 64 scored cases,
four viewpoints, three attackers) found no structural or record link between a payer and a payee; every right guess
came from the accepted timing and amount limits above, or from a tie through Helius closed the same day. Two fixes made
after it, one deposit shape and one size for sealed requests, are in production with their live checks pending. **There
has been no external audit.** The conditions set on 2026-10-07 for a v2 mainnet launch were an external review, an
attack test on the new record format, and a pass that trims the programs' size and launch cost; mainnet is now for
V1 fixed envelopes (D78, 2026-11-30). The design (security profile R: Poseidon2, a four-element
fingerprint, verifier challenges from a cubic extension field) and its figures are in
[`docs/WHITEPAPER-v2.md`](docs/WHITEPAPER-v2.md).

## Architecture

**Programs on devnet:**

| Program | Devnet id | Role |
|---|---|---|
| `zk_shielded`, V1 deployment | `5oHDafYpAwjBszmUompHeZSh3BEXJfLdSxu9M2kfQcUR` | the V1 envelope pool, a separate deployment of the pool program; its settings are in `2yA5BvjDvAotYxG2MtbhNW19GwgktGyBLBztHpyCtux5`. Deployed 2026-11-29 at slot 527429030, last upgraded at slot 527446225 |
| `p01_stark_verifier_v2`, V1 deployment | `EPxd3hsCPTbyXf5LoDxTz9sd7Tky32oAfP3dgJJUFcmu` | the V1 envelope verifier. Deployed 2026-11-29 at slot 527428319 |
| `zk_shielded` | `GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c` | v2, parked: the pool for v2 deposits, payments, claims and the move of v1 notes; it still holds the v1 pools. Upgraded for v2 on 2026-10-04, last on 2026-10-06 |
| `p01_stark_verifier_v2` | `DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN` | the v2 verifier, parked. Deployed 2026-10-04, last upgraded 2026-10-06 |
| `p01_stark_verifier` | `DGY37k3Jt7cbrfNa9rxyLZVcFB7S7A2NqtVpkh9fWQvs` | the verifier of the original v1 pool (eight v1 circuits) |
| `p01_registry` | `QaQwpvBi1EQpevNE21D2oNBHFsLtoLwa7aXH26zRhQB` | merchant services and stealth meta-addresses of the original v1 pool |
| `p01_relayer` | `2okhzLVr6FEq5jP19KT6VurcSutx2zE4RhkRamrk5WpW` | deployed, not operated |

**Off chain, V1:** the web app at styx.cash (Vercel) serves the envelope wallet, rebuilds the V1 pool's public windows
from finalized devnet history (`/envelope-service/api/v2/mirror`) and is the Oblivious HTTP relay to our V1 relay on
Railway (`ops/styx-enveloppes-devnet`). That relay runs this repository's wrapper around a bundle built from trial
commit 3f9db78c and uploaded from outside git (deployment audit, 2026-11-30); the isolated deployment is described in
[`apps/web/envelope-runtime/README.md`](apps/web/envelope-runtime/README.md) (in French).

**Off chain, v2:** the web app at styx.cash (Vercel) is the Oblivious HTTP relay and the read proxy; the worker on Railway
(`ops/styx-v2-ticker`, code in `packages/pool-core/src/server`) is the gateway, the relayer, the checkpoint crank and the
mirror of the pool's public windows.

```
Protocol-01/
├── apps/web/                  Next.js app at styx.cash: the V1 envelope wallet and the parked v2 app (behind NEXT_PUBLIC_STYX_V2=1)
│   └── envelope-runtime/      the V1 envelope screens, from trial commit 3f9db78c
├── packages/
│   ├── pool-core/             the v2 core: wallet, plug-and-play API, prover client, chain, transports, worker (unpublished);
│   │                          envelope-runtime/ inside it is the V1 envelope client
│   ├── pay-core/              internal, v1 stealth adapters of the web app (unpublished)
│   ├── stark-prover/          the v1 prover (v1 only)
│   ├── merchant-sdk/ auth-sdk/  v1 only (see each README); merchant-sdk frozen until v2 subscriptions
│   └── rpc-config/            Solana RPC failover helper
├── v2/                        the v2 Rust workspace: Poseidon2, the extension-field transcript, the v2 circuit and its WASM
├── programs/                  the Anchor programs above
├── stark/                     the v1 Rust prover and its eight AIRs
├── ops/styx-enveloppes-devnet/ the V1 relay's wrapper and Railway settings
├── ops/styx-v2-ticker/        the v2 worker's build and Railway settings
└── tools/, verify/            the soundness-figure generator and chain probes
```

Each package README says whether it is current, v1 only or legacy, and what is on npm (checked 2026-10-07).

## For partners: the private balance in two calls

This is the v2 API, parked since 2026-11-30. The V1 envelope client (`packages/pool-core/envelope-runtime`) is not
documented for partners yet.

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

## The original v1 pool, the devnet fallback

This section is about the original v1 pool, not V1 fixed envelopes. The original v1 pool moved fixed notes of 0.1, 1 or 10 SOL (earlier 1 SOL only) through the same `zk_shielded` program and the v1 verifier.
It stays on devnet as the fallback: v1 notes you hold count in your v2 balance and move into v2 when a send needs them.
Notes of the closed 100, 500 and 1,000 SOL pools cannot move. The original v1 pool stays on devnet as a fallback
(founder decision, 2026-10-06); mainnet is for V1 fixed envelopes (D78, 2026-11-30). Its internal, AI-assisted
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

The V1 envelope wallet is served by the same app at `/app?wallet=phantom` and `/app?wallet=styx`; it talks to its own
isolated devnet deployment, described in [`apps/web/envelope-runtime/README.md`](apps/web/envelope-runtime/README.md).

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
