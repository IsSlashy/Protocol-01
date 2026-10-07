# @protocol-01/pool-core

**Status (2026-10-07): current. The client core of Styx v2, the private balance that runs on Solana devnet at styx.cash.
Not published on npm (`"private": true`; `npm view @protocol-01/pool-core` answered 404 on 2026-10-07). Devnet only, not
externally audited.** The styx.cash web app and the hosted worker are built on it. A partner app uses it from this
repository, as a workspace package.

What it holds: the wallet core (`createStyxWallet`), the plug-and-play private balance (`./easy`), the STARK prover
client and its WASM, the pool's instruction builders and accounts (`./chain`), the relayer and mirror clients, the
Oblivious HTTP transport (`./transport/ohttp`, `./transport/ohttpRead`), the proof of work, and the worker's own server
code (`./server`, `./relayer`, `./mirror`).

## The plug-and-play API (`@protocol-01/pool-core/easy`)

Two calls open a private balance: one wallet signature for a local key, then `openPrivateBalance`. When the device holds
no balance yet, the open creates one silently, from a random master secret drawn on the device (never from a wallet signature); later
opens find it again. The sync runs in the background and is never awaited by an open.

```ts
import { unlockMessage, localKeyFromSignature, openPrivateBalance, restorePrivateBalance } from '@protocol-01/pool-core/easy';

// 1. One signature of a fixed, domain-bound message. It sends no transaction and costs nothing.
const msg = new TextEncoder().encode(unlockMessage({ domain: 'your.app', address: wallet.publicKey.toBase58() }));
const localKey = localKeyFromSignature(await wallet.signMessage(msg), wallet.publicKey.toBase58());

// 2. Open (or create) the private balance kept on this device, sealed under that key.
const pb = await openPrivateBalance({ deps, storage, windows, localKey });
pb.on((e) => render(pb.wallet.balance(), pb.syncState()));
```

- `deps`: the wallet's dependencies, except storage: the v2 WASM (`loadV2WasmInline()`), a prover client
  (`createProverClient(workerBackend(...))` or `inlineBackend`), the relayer (`httpRelayer`, or `relayerRoute` for the
  sealed Oblivious HTTP route), the mirror (`httpMirror`), the chain reader (`connectionPoolChain`) and the pool accounts
  (`pdas.config(era)`, `ZK_SHIELDED` from `./chain`). The web app's wiring, apps/web/lib/v2/live/PayV2Live.tsx, is the
  reference; it also adds the proof of work (`powFetch` from `./transport/pow`).
- `storage`: a key-value store for this balance (one per wallet address). `windows`: an optional store for the public
  mirror windows, so a reopen fetches only new epochs; every window is still checked against the chain.
- `WrongLocalKeyError`: the device holds a balance sealed under another key. Offer a restore from the 24 words.
- `restorePrivateBalance({ ...options, words })`: rebuilds the balance from its 24 words alone, by scanning the pool.
  `RestoreMismatchError` and `RestoreRefusedError` change nothing.
- The returned `PrivateBalance`: `wallet` (below), `created`, `sync()`, `syncState()`, `backup()` (whether the 24 words were
  noted, and whether it is urgent), `words()` (show them only on the user's request), `markWordsNoted()`, `canRestore()`,
  `restore(words)`, `on(listener)`, `close()`.

## The wallet calls (`pb.wallet`)

Amounts are lamports, as `bigint`.

| Call | What it does |
|---|---|
| `balance()` | the total, the v2 notes ready and maturing, held v1 notes, the backup state |
| `createRequest({ amountLamports? })` | a payment request into this balance; leave the amount out to let the payer choose. Returns `{ id, text }` |
| `staticAddress()` | the static Styx address (a payment to it is sealed with ML-KEM-768 combined with X25519) |
| `planPayment({ to, amountLamports })` | plans a payment; `to` is `{ kind: 'request', text }`, `{ kind: 'static', text }`, `{ kind: 'address', address }` (a withdrawal to a Solana address) or `{ kind: 'claim' }` (a bearer payment link). The plan carries the fee and the guard's verdict, including its notice |
| `prepare(plan)` then `send(prepared)` | proves on the device and submits through the relayer. A claim payment returns its link in `claimLink` |
| `withdraw({ address, amountLamports })` | a withdrawal to a Solana address; to your own wallets it keeps the guard (a wait of at most about 10 minutes) |
| `claim(linkText)` | claims a payment link into this balance |
| `claimRefunds()`, `refundClaim(id)` | takes back a link that expired unclaimed |
| `planDeposit({ targetLamports })`, `planPaymentTopUp({ amountLamports })` | which deposit sizes to make, and how far apart |
| `deposit(door, signer)` | one deposit of one size, signed by the user's wallet (`signer.sendDeposit`) |

What a partner must say to its users, as the styx.cash app does: deposits are public (size, time, the wallet that paid);
a send leaves at once and, when few people deposited since the payer's deposit or few could cover the amount, the
receiver could match it by its time or its amount (the plan's guard notice says when); a withdrawal to an ordinary Solana
address shows that address and the amount; the sender of a payment link sees when it is claimed. The full list is in
docs/CHANGELOG-v2.md, "Known limits", and docs/WHITEPAPER-v2.md.

## Tests

`npx vitest run` (unit and end to end), `npx vitest run -c vitest.timing.config.ts` (timing, wants the machine to
itself), `npx vitest run -c vitest.litesvm.config.ts` (the real programs in litesvm). The plug-and-play API is covered by
test/easy.test.ts and test/recoverable.test.ts (a words-only recovery, end to end).

## License

PolyForm Strict 1.0.0, as the rest of this repository (see the root README).
