# Styx (formerly Protocol 01): Evaluator Guide

> Quick start for Colosseum Frontier judges (Superteam IE / Quantum Ireland track) and for anyone evaluating a grant application.
> Narrative and market story: the [pitch deck](https://protocol-01.dev/pitch-deck.pdf). Technical write-up: the [design document](https://protocol-01.dev/protocol-01-design-document.pdf) and the root [`README.md`](../README.md).
> Every figure on this page names the document it was measured in; the latest numbers are in [`BENCHMARK-2026-09-13.md`](./BENCHMARK-2026-09-13.md).

This page is built to let an evaluator confirm in five minutes that the project exists, runs, and ships what the application claims.
The v2 section below was checked on 2026-10-07; the v1 sections after it describe v1 as checked against devnet and the npm registry on 2026-09-14.

---

## Styx v2 in two minutes (2026-10-07)

- **Live on Solana devnet at [styx.cash](https://styx.cash) since 2026-10-07, 10:11 Paris time.** Test SOL only, no mainnet, not externally audited. v1 stays on devnet as the fallback and will not go to mainnet. Every v2 line names its test or devnet record in [`CHANGELOG-v2.md`](./CHANGELOG-v2.md); the design, the measurements and the limits are in [`WHITEPAPER-v2.md`](./WHITEPAPER-v2.md), each fact backed by a row of [`CLAIMS-v2.md`](./CLAIMS-v2.md).
- One private balance pays any amount up to 10 SOL to a Styx address, a payment request, a payment link or a Solana address. Deposits are public, in ten sizes from 0.005 to 5 SOL (pool settings, 2026-10-04).
- Each payment carries a STARK proof made in the browser (Poseidon2, a four-element fingerprint, challenges from a cubic extension field) and checked in full on chain by `p01_stark_verifier_v2`. Our relayer signs and pays the pool transaction, so the user's wallet does not sign it.
- A payment to a Styx address is sealed with ML-KEM-768 combined with X25519. The private balance's secret is drawn on the device, not derived from a wallet signature; Solana signatures, and so the deposits, stay Ed25519.
- No browser request reaches Helius: payments, reads and deposits go sealed through styx.cash (an Oblivious HTTP relay) to our worker. Styx runs both, so the split holds only while their logs are never joined.
- Measured (devnet): 30 payments from a funded balance, median 20.0 s, p90 33.0 s (2026-10-06); one payment through the private route 32.5 s (2026-10-07).
- Limits, stated in the app: sends leave at once, so in quiet periods a receiver could match a payment to its deposit by its time or its amount (a hold on money just added is built against this and is not released yet: `docs/CHANGELOG-v2.md`, "Not released yet"); the sender of a link sees when it is claimed; on devnet most of the crowd is our own test wallets. The third internal attack pass (2026-10-07) found no link between payer and payee beyond those accepted limits; it was internal, not an external audit.
- Try it: open [styx.cash/app](https://styx.cash/app) with a devnet wallet, connect (two signatures, no transaction), then Receive or Send. Subscriptions are parked for deeper work (2026-10-07).

---

## TL;DR of v1 (30 seconds, as of 2026-09-14)

v1 is now the devnet fallback. The lines below describe it as it was before v2.


- Private payments on Solana: a shielded pool where the proof is hash-based (STARK over Goldilocks / Poseidon, no trusted setup) and the stealth-address key exchange is hybrid X25519 + ML-KEM-768, the NIST post-quantum KEM. Those keys are derived from the Ed25519 wallet, not drawn on their own: the SDK derives the stealth ML-KEM seed from the same mnemonic seed as the Ed25519 keys, and the web app's note-encryption keys come from one Ed25519 wallet signature, so the keys are only as safe as that Ed25519 wallet secret: post-quantum describes the choice of primitives, not the key custody. The web withdrawal pays an address derived by HKDF from an Ed25519 wallet signature, with no KEM at all.
- Three Anchor programs on the product path, live on devnet (verifier, shielded pool, registry), and the relayer program deployed beside them with no node operating it, so every spend is submitted by the spender's own one-time key. No other program is left in the repo (see the table below).
- Five STARK circuits used by the product (C0, C1, C3, C6, C7), proven on the user's device from a WASM blob and verified on-chain by an FRI verifier written for Solana, which accepts eight: C2, C4 and C5 have no caller in any client since 2026-09-23 and stay in the verifier until the v2 redeploy. All eight were proved and verified on devnet on 2026-09-12 with the previous blob `0ad6d7f1` (C7 spend: 890,643 CU, both phases in one transaction, `BENCHMARK-2026-09-13.md` §6). The blob shipped since 2026-09-23 (`241caaab`, 240,172 bytes) proves only those five and has one circuit-7 proof verified on devnet (1,083,301 CU for the transaction: phase 1 889,882 + phase 2 193,269; slot 502,692,190); no proving time is measured on it yet.
- Measured on devnet 2026-09-12 with the previous blob `0ad6d7f1` (`BENCHMARK-2026-09-13.md` §6c): shield 1 SOL 18.6 s, private subscription 23.0 s, private withdrawal 20.8 s, end to end through the app's own code. Not re-measured on `d5583d41` or `241caaab`; `docs/BENCHMARK-METHOD.md` is the harness for that.
- Android APK (latest tag v1.0.3), Chrome MV3 extension, Next.js web app, 7 npm packages under `@protocol-01` with their source in this repo.
- Built solo by Slashy Fx. Not audited, not on mainnet; both are stated on the site.

---

## Ireland and Quantum Ireland fit (1 minute)

- Pitched in person at Dogpatch Labs Dublin on 2026-04-27.
- Aligns directly with Quantum Ireland's mission of post-quantum readiness, applied to a shipped Solana product rather than a research paper.
- The commercial wedge of v1 was private recurring subscriptions for any merchant, registered on-chain through `p01_registry`. v2 subscriptions are parked for deeper work (2026-10-07).

---

## Try v1 in 5 minutes (as of 2026-09-14)

For v2, use [styx.cash/app](https://styx.cash/app) (above). The options below describe v1. They are independent.

### Option A. Use the web app (fastest)

1. Open [protocol-01.dev](https://protocol-01.dev) with a devnet wallet that holds some SOL (`solana airdrop 2 --url devnet`).
2. Shield 1 SOL. The STARK proof is generated in a worker in your browser; the flow was measured at 18.6 s end to end on devnet on 2026-09-12, with the previous blob `0ad6d7f1` (`BENCHMARK-2026-09-13.md` §6c).
3. Withdraw it to another address. The withdrawal transaction names no deposit field; the same measurement (blob `0ad6d7f1`) puts it at 20.8 s.

The web app on `master` carries a prover blob the verifier deployed on 2026-09-12 accepts: `0ad6d7f1` from 2026-09-12 (`HANDOFF-2026-09-13.md` §7), `d5583d41` from 2026-09-20, `241caaab` since 2026-09-23.

### Option A'. Install the Android APK

1. The mobile app is paused and no download link is given here (latest tag v1.0.3, 2026-06-16; the launcher still shows "Protocol 01", the build predates the rename).
2. Install on a physical Android device, Android 10 / API 29 or newer (allow "Install from unknown sources" when prompted).
3. Create a wallet, save the 12-word seed, set a PIN; the Privacy tab shields on devnet and the Streams tab subscribes to a seeded demo merchant.

> Known limit, stated in the README: the v1.0.3 APK's prover blob predates the verifier redeployed on 2026-09-12, so its proofs are rejected by the chain until a new APK is released. Use Option A for a working end-to-end flow today.

### Option B. Inspect and build the code

The repository has been private since 2026-10-02. With access, the prerequisites and commands of the root [`README.md`](../README.md) ("Developers") apply; the v1 ones were:

```bash
pnpm install

pnpm dev:web        # Next.js marketing site + docs at http://localhost:3000
pnpm dev:mobile     # Expo dev client (requires a connected Android device or emulator)

pnpm test           # Turbo orchestrated unit tests across all packages
```

Test status per suite as of 2026-09-13 is in [`HANDOFF-2026-09-13.md`](./HANDOFF-2026-09-13.md) §4c; the live devnet flows (`liveDevnet*.test.ts` in `apps/web`) are the ones timed in the benchmark.

Useful entry points are listed in the root [`package.json`](../package.json) under `scripts`.

### Option C. Verify devnet deployments

Source of truth for program ids: the `declare_id!` in each crate under [`programs/`](../programs/), mirrored in [`Anchor.toml`](../Anchor.toml) `[programs.devnet]`. Checked against the devnet cluster on 2026-09-14.
Every link below points to Solana Explorer on devnet.

**On the product path, live:**

| Program | Role | Devnet program id |
| --- | --- | --- |
| `p01_stark_verifier_v2` | The v2 verifier, deployed 2026-10-04, last upgraded 2026-10-06 | [`DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN`](https://explorer.solana.com/address/DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN?cluster=devnet) |
| `p01_stark_verifier` | The v1 on-chain FRI/STARK verifier written for Solana, 8 circuits; redeployed 2026-09-12, slot 497,235,406, 801,457 bytes | [`DGY37k3Jt7cbrfNa9rxyLZVcFB7S7A2NqtVpkh9fWQvs`](https://explorer.solana.com/address/DGY37k3Jt7cbrfNa9rxyLZVcFB7S7A2NqtVpkh9fWQvs?cluster=devnet) |
| `zk_shielded` | Shielded pool: the v2 private balance since 2026-10-04 (upgraded; last upgraded 2026-10-06), and the v1 pools: shield, unshield v4, subscribe v4, pause, resume, permissionless claim | [`GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c`](https://explorer.solana.com/address/GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c?cluster=devnet) |
| `p01_registry` | On-chain merchant registry + stealth meta-address directory | [`QaQwpvBi1EQpevNE21D2oNBHFsLtoLwa7aXH26zRhQB`](https://explorer.solana.com/address/QaQwpvBi1EQpevNE21D2oNBHFsLtoLwa7aXH26zRhQB?cluster=devnet) |
| `p01_relayer` | Relay program (deployed; no hosted node operates it since 2026-08-28) | [`2okhzLVr6FEq5jP19KT6VurcSutx2zE4RhkRamrk5WpW`](https://explorer.solana.com/address/2okhzLVr6FEq5jP19KT6VurcSutx2zE4RhkRamrk5WpW?cluster=devnet) |

**Deleted from the repo on 2026-09-23**, since no shipping flow called them: `p01_arcium` (its program `FH1JiQRU…` was closed on devnet on 2026-09-22, slot 502,629,197), `p01_liquidity` (still deployed at `6PfFkvjX…`, deactivated, called by nothing), and `p01_zkspl`, `stream`, `subscription` and `whitelist`, whose declared ids were never deployed on devnet.

**Closed on devnet on 2026-09-13 and deleted from the repo** ([`HANDOFF-2026-09-13.md`](./HANDOFF-2026-09-13.md) §11, §12): `specter`, `p01_quantum_vault`, `p01_quantum_wallet`, `p01_fee_splitter`. Older deployments of some of them under superseded ids still exist on devnet; no crate declares them and no product path calls them.

---

## Architecture at a glance

```
User generates a STARK proof on-device (Rust prover compiled to a 240,172-byte WASM blob, Goldilocks / Poseidon)
    -> Proof uploaded in 4,096-byte transaction v1 chunks (21 to 25 per proof) and verified by the on-chain FRI verifier
       (C7 spend: 890,643 CU, both phases in one transaction, measured with blob 0ad6d7f1 on 2026-09-12)
        -> zk_shielded applies the state transition
            -> Funds land at a fresh payout address, one per note, derived by HKDF from one Ed25519
               wallet signature (no KEM: an adversary who recovers the wallet key re-derives it)
```

What the pool hides and what it does not is stated precisely in the README section "What is hidden, and what is not"; read that before relying on it.
Three things the transaction still shows, whatever the roadmap's Tx-Opacity items say: the relayer program is deployed but no node operates it, so the spender's own one-time key submits every spend; the web client does not pad proofs, so proof length and circuit id are written in clear into the proof buffer (`init_proof_buffer_v3`); and the payee's lamport delta shows the denomination (a 1 SOL note pays 0.995 SOL).
Groth16 was fully retired during the March 2026 migration; the legacy Circom circuits have since been deleted, and on 2026-09-23 so were the last Groth16 files the apps still bundled.

---

## Code stats

- 4 Anchor crates under `programs/`, all deployed on devnet on the product path (the relayer among them, with no node operating it); six more were deleted on 2026-09-23 (table above).
- 8 STARK AIRs in `stark/src/air/`: subscriber ownership, denominated pool (pool commitment), balance proof, Merkle path, confidential balance, transfer, Merkle update (shield), spend (unshield v4, subscription v4). The product proves five of them (C0, C1, C3, C6, C7); C2, C4 and C5 stay for the deployed verifier until the v2 redeploy. All eight carry a blinding mask, and every committed value of a proof is measured uniform in it by the X5 test on all eight. The simulation argument in [`zk-simulation-argument.md`](./zk-simulation-argument.md) does not hold as written (audit v1, finding F69): the next-row openings it treats as unpublished are published and Merkle-checked, so no statistical-hiding claim is made until a corrected simulator is executed; no witness leak is shown.
- Test counts per suite: [`README.md`](../README.md#testing) (measured 2026-08-04) and [`HANDOFF-2026-09-13.md`](./HANDOFF-2026-09-13.md) §4c (2026-09-13).
- 7 npm packages published under `@protocol-01/*` with their source in this repo (versions read from the registry 2026-09-14): p01-js, merchant-sdk, auth-sdk, privacy-sdk, specter-sdk, stark-prover, rpc-config. The repo holds 8 (pay-core is unpublished). arcium-sdk, privacy-toolkit, zk-sdk and zkspl-sdk stay on npm as published; their source was deleted on 2026-09-23.
- Prover bundled as a 240,172-byte WASM blob (`packages/stark-prover/wasm/p01_stark_bg.wasm`, digest prefix `241caaab`), run in a browser worker on the web and inside a hidden WebView on Android.

> If a number above looks off, treat the file paths as the source of truth, not this summary.

---

## Where to focus your review

For v2: [`packages/pool-core/`](../packages/pool-core/) (the client core, its plug-and-play API and the worker), [`programs/p01_stark_verifier_v2/`](../programs/p01_stark_verifier_v2/) (the v2 verifier) and [`v2/`](../v2/) (Poseidon2, the extension-field transcript and the v2 circuit). For v1, these five paths give the densest view of the work in the shortest time.

- [`programs/p01_stark_verifier/`](../programs/p01_stark_verifier/): an on-chain FRI/STARK verifier written for Solana, eight circuits, Goldilocks field; C7 spend verified at 890,643 CU in one merged transaction with blob `0ad6d7f1` (`BENCHMARK-2026-09-13.md` §6); with `d5583d41` at 889,691 CU for phase 1 plus 192,317 CU for phase 2 (1,082,158 CU for the transaction); with `241caaab` at 889,882 CU for phase 1 plus 193,269 CU for phase 2 (1,083,301 CU for the transaction).
- [`stark/`](../stark/): STARK prover (Goldilocks arithmetic from winterfell 0.10), Poseidon AIRs, blinding masks, the X5 uniformity test (`stark/src/compact/zk_hiding.rs`), WASM build that the web, extension and mobile clients consume.
- [`programs/p01_registry/`](../programs/p01_registry/): service registry, the surface that turns the privacy layer into a private subscriptions product.
- [`programs/zk_shielded/`](../programs/zk_shielded/): shielded pool, STARK-only since March 2026, including subscribe / pause / resume; there is no cancel and no refund, by design (README, "Service Registry + Private Subscriptions").
- [`apps/web/`](../apps/web/): the client that carries the current prover blob; the live devnet flows timed in the benchmark are its `liveDevnet*.test.ts`.

---

## Licensing for evaluation

This repository has been private since 2026-10-02; its code is licensed under the
[PolyForm Strict License 1.0.0](../LICENSE). Cloning the repo, running
`pnpm install`, building the APK, installing it on a test device, running it
and evaluating it are permitted for noncommercial purposes, for judges and for
everyone else. Redistribution, changes or derivative works, and commercial use
need a written license from Volta Team
([styx.cash/licenses](https://styx.cash/licenses)). (An earlier
revision of this file described a proprietary license with a judge-only
evaluation grant; the repository moved to MIT on 2026-08-04, and new work moved
to PolyForm Strict 1.0.0 on 2026-09-22. Every commit before the one that replaced
the MIT License, and every npm version published before 2026-09-22, are
available under the MIT License:
[LICENSE-MIT-BEFORE-POLYFORM](../LICENSE-MIT-BEFORE-POLYFORM).)

---

## Contact

- Author: Slashy Fx (Volta Team)
- Twitter / X: [@Styx_PQ](https://x.com/Styx_PQ)
- Discord: [discord.gg/EfqnVmb2dV](https://discord.gg/EfqnVmb2dV)
- Website: [styx.cash](https://styx.cash)

For partnership, investment, or licensing questions outside of the hackathon evaluation, reach out via X DM or Discord.
