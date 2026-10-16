# Styx: getting paid as a merchant or a partner app (devnet)

> **Note, 2026-10-16.** Partners will integrate through the Styx button, the only public SDK (in development).
> `@protocol-01/pool-core/easy` is internal and not offered to partners. This document predates that decision; the
> rest of it is unchanged.

**Status (2026-10-07).** Styx v2 has run on Solana devnet at styx.cash since 2026-10-07: test SOL only, no mainnet,
not externally audited. v2 is send and receive; subscriptions are parked for deeper work (2026-10-07). Sources:
[`CHANGELOG-v2.md`](./CHANGELOG-v2.md) and [`WHITEPAPER-v2.md`](./WHITEPAPER-v2.md).

| Goal | Use | Status |
|---|---|---|
| Get paid with no code | the styx.cash app: a payment request or your Styx address, shared as a link | v2, live on devnet |
| Let your own app hold a private balance, request, pay and withdraw | `@protocol-01/pool-core/easy`, from this repository | v2, unpublished |
| Recurring billing, "Login with Protocol 01" | `merchant-sdk` (frozen), `auth-sdk` | v1 only (below) |

## Path A: no code, the app

1. Open [styx.cash/app](https://styx.cash/app) on devnet and connect. Two signatures, no transaction, nothing to pay.
2. **Receive**, then either a payment request (a set amount, or the payer chooses) or your Styx address (static, reusable).
3. Share the link. It looks like `https://styx.cash/pay#request=...` or `https://styx.cash/pay#address=...`: the payment
   details sit after the `#`, a part of the address the browser never sends to a server.
4. The payment appears in your private balance once it lands. Withdraw to any Solana address from 0.0016 SOL; a
   withdrawal to an ordinary address shows that address and the amount on chain.

## Path B: your app holds the private balance

`@protocol-01/pool-core/easy` creates or opens a private balance with one wallet signature and syncs it in the
background. The full API, the dependencies your app must wire and what to tell your users are in
[`packages/pool-core/README.md`](../packages/pool-core/README.md).

```ts
import { unlockMessage, localKeyFromSignature, openPrivateBalance } from '@protocol-01/pool-core/easy';

const msg = new TextEncoder().encode(unlockMessage({ domain: 'shop.example', address }));
const localKey = localKeyFromSignature(await wallet.signMessage(msg), address);
const pb = await openPrivateBalance({ deps, storage, windows, localKey });

// ask for 0.25 SOL; hand `text` to the payer (or wrap it in a styx.cash/pay# link)
const { id, text } = await pb.wallet.createRequest({ amountLamports: 250_000_000n });

// the sync finds the payment: watch the balance
pb.on(() => console.log(pb.wallet.balance().totalLamports));
```

To pay out: `pb.wallet.withdraw({ address, amountLamports })`. To pay someone's request or Styx address:
`planPayment`, then `prepare`, then `send`. A bearer payment link: `planPayment({ to: { kind: 'claim' }, ... })`, whose
`send` result carries `claimLink`.

### What your users must be told

As the styx.cash app does, before they pay:

- Deposits are public: their size, their time and the wallet that paid.
- Sends leave at once. When few people deposited since the payer's deposit, or few could cover the amount, the receiver
  (you) could match the payment to the payer's deposit by its time or its amount. The plan's guard notice says when.
- A withdrawal to an ordinary Solana address shows that address and the amount.
- Devnet only, not externally audited, and on devnet most of the crowd is our own test wallets.

A merchant who knows its customer through an account of its own knows that customer, whatever the payment hides.

### Questions for your counsel

Whether accepting payments through a private pool, running or embedding a relay, or holding user balances in your app
needs a licence, a registration or specific disclosures where you operate is not answered here.

## v1 only: subscriptions, the pay button and Login with Protocol 01

These packages work with v1 on devnet and are not maintained for v2. Each README opens with its status and what is on
npm (checked 2026-10-07):

- [`merchant-sdk`](../packages/merchant-sdk/README.md): v1 subscription vaults (register a service, check entitlement,
  collect). v1 subscriptions are one-way: no cancellation, no protocol refund. Frozen since 2026-10-16: private in this
  repository and no longer published, until v2 subscriptions resume.
- [`auth-sdk`](../packages/auth-sdk/README.md): "Login with Protocol 01" through the P01 mobile app, which is paused.

Do not start a new integration on them. v2 subscriptions will be documented when they come back.

`privacy-sdk`, `specter-sdk` and `p01-js` (the v1 pay button) were retired on 2026-10-16 and deleted from this
repository; the versions already on npm stay as published, v1 only and no longer maintained.
