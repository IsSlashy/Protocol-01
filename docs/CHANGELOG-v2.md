# Styx v2 changelog

Styx v2 has run on Solana devnet at styx.cash since 2026-10-07, 10:11 Paris time. Devnet only: test SOL, no real funds, no mainnet deployment. Not externally audited. v1 stays deployed on devnet as the fallback and will not go to mainnet.

Each line names the test or the devnet record behind it. Tests and records live in our repository, which has been private since 2026-10-02; the transactions are public on Solana devnet.

## What v2 adds over v1

- **Any amount.** v1 moved fixed notes of 0.1, 1 or 10 SOL. v2 pays any amount up to 10 SOL from one private balance, filled by deposits in ten sizes from 0.005 to 5 SOL. Backed by: the pool settings written on devnet on 2026-10-04 (deployment record, section 5) and 30 payments of 0.12 SOL on 2026-10-05 (deployment record, section 8).
- **Your wallet does not sign your payments.** Our relayer signs and pays each pool transaction, so a reader of the chain sees the relayer, not your wallet. Backed by: the fee payer of every measured pool transaction is the relayer key (launch log p03-pay-ohttp, 2026-10-07; WP10d transaction shapes, 2026-10-06).
- **A new verifier, checking every proof in full on chain.** p01_stark_verifier_v2, deployed on devnet on 2026-10-04, checks each proof over the transactions our relayer submits: 60.7 per payment on average over 30 payments (2026-10-05). The hash is Poseidon2 with a four-element fingerprint, and the challenges come from a cubic extension field: the design answer to v1's findings F2 and F52. Backed by: the deployment record, sections 3 and 8; MAINNET-BUDGET, section 3.
- **Pay a Styx address.** A static address you can share. A payment to it is sealed for you with post-quantum encryption, ML-KEM-768, combined with X25519; every record on chain has the same size and shape. Backed by: pool-core e2e.test.ts; web StyxAddress.test.tsx; a browser payment to a Styx address on 2026-10-07.
- **Payment requests and payment links.** A request lets someone pay into your private balance, the amount set by you or by the payer. A link works like cash: whoever holds it claims it, with no wallet; the sender sees when. Backed by: pool-core wp10e.test.ts and claim.test.ts; one link paid and claimed on devnet on 2026-10-07 (deployment record, WP10e section E).
- **Clickable share links.** A payment request, a Styx address or a payment link is shared as an https link to styx.cash/pay; the payment itself sits after the #, a part of the address the browser never sends to a server. Backed by: web payLink.test.ts, ShareLinks.test.tsx and PayLinkPage.test.tsx; a preview run on 2026-10-07, 14:22 to 14:32Z.
- **Withdraw to any Solana address,** from 0.0016 SOL, on a 0.0001 SOL grid. Backed by: two browser payouts to fresh addresses on 2026-10-07, 23.3 s and 24.4 s from the click.
- **A private balance that opens by itself.** Connecting asks for two signatures, one for your keys and one that unlocks the copy kept encrypted in your browser; neither sends a transaction or costs anything. The balance syncs in the background. You write down 24 words when the app reminds you, and those words alone restore it. Backed by: pool-core easy.test.ts and recoverable.test.ts (a words-only recovery, end to end); web PlugAndPlay.test.tsx; browser runs on 2026-10-07.
- **Sends leave at once.** No send waits for a crowd. Below 20 people since your own deposits, the app says in one line that the receiver could match the payment by its time. Backed by: pool-core point82.test.ts; a browser payment from an empty private balance on 2026-10-07, 134 s from the click with no crowd.
- **The notice also covers the amount.** When few people deposited at least the amount you send, the same line adds that the receiver could also find you by the amount, and gives their number. The send still leaves at once. Backed by: web FreeAmountSend.test.tsx (a small crowd adds the amount line, a large crowd shows neither line), 2026-10-07.
- **To my wallet.** Send has a To my wallet button that fills the receiving address with the wallet you connected; the payment is then planned as your own withdrawal, with the guard below. Backed by: web FreeAmountSend.test.tsx (the button fills the address and the plan is an own withdrawal; no button without a connected wallet), 2026-10-07.
- **A payment link says its deadline.** The claim page says how long is left to claim the link, and that claiming takes a few seconds. Backed by: web FreeAmountSend.test.tsx (the claim line is a deadline, in EN and FR), 2026-10-07.
- **Your own withdrawals keep their guard, for at most about 10 minutes.** To the wallet you connected, a wallet you withdrew to before, or a wallet that funded your deposits: the app warns when the amount would match a payment you received and offers a different amount. If few others withdrew since you were paid, or few people deposited since your deposits, it waits for them, at most 8 to 12 minutes after the click (drawn at random), then sends anyway. Backed by: pool-core point82.test.ts, point84.test.ts, wp10f.test.ts, wp10e.exitShift.test.ts and wp10e.exitShift.wallet.test.ts; web OwnWithdrawal.test.tsx; the browser run of 2026-10-07.
- **Deposits go one at a time.** Several deposits at once from one wallet would show the amount, so a wallet deposits one size at a time: within an hour of a deposit it waits, and a top-up that needs several sizes makes one now and the next ones 1 to 6 hours apart. A send that one deposit covers leaves after that deposit. Backed by: pool-core wp10f.wallet.test.ts and topup.test.ts; web FreeAmountTopUpRequest.test.tsx.
- **Your v1 notes move into v2.** Held notes of the 0.1, 1 and 10 SOL pools count in your balance and move into v2 when a send needs them. Backed by: pool-core migrate.test.ts; a migration on devnet on 2026-10-05 (deployment record, section 6d).
- **A private route for your IP address.** On styx.cash this site relays your payment as a sealed message (Oblivious HTTP): it sees your IP address, not the payment; our worker sees the payment, not your IP address. Backed by: pool-core ohttp.test.ts; a payment through it on 2026-10-07, 32.5 s (launch log p03-pay-ohttp).
- **No IP address reaches Helius.** The app reads the chain, sends your deposits and waits for your payments through this site; your browser opens no connection to Helius. Backed by: pool-core ohttpRead.test.ts and pollLogs.test.ts; web v2ReadRoute.test.ts and v2OhttpReadRelay.test.ts; two browser runs on 2026-10-07 with 0 requests from the page to Helius or another RPC host, one sealed through a local read gateway, one on a preview through the site's plain read proxy.
- **Sealed reads through our worker.** Since 2026-10-07, about 18:25 Paris, our worker offers its read route: the app's reads and your wallet-signed deposits go sealed through this site to the worker, so this site sees your IP address and not what is read, and the worker sees what is read and not your IP address. If the route is unavailable, this site passes them on in clear and sees both, and the line before you send says so. Backed by: pool-core ohttpRead.test.ts; web v2OhttpReadRelay.test.ts; the internal attack test of 2026-10-07 (pass 3), whose live sample after the change counted 6 users, 0 requests to Helius or any other third party, 4,575 sealed reads and no plain read.
- **Sealed requests have one size.** Every sealed request to our worker is padded before it is sealed to one size per kind: a submission to the submission size plus 1,024 bytes, a request that only asks for something to 512 bytes. This site, which relays them, can no longer tell a payment from a link or a withdrawal by its size. Backed by: pool-core ohttpPad.test.ts; in production since 2026-10-07, about 20:29 Paris. A live check that every sealed submission has one size is pending.
- **Every deposit has the same shape.** Every deposit sets the app's own compute limit (310,000 units) and price (1,000 micro-lamports per unit, 310 lamports at the limit). A wallet extension that adds its own price only when none is set now leaves the same instructions and the same fee as any other wallet. Backed by: pool-core depositShape.test.ts and depositFee.test.ts; in production since 2026-10-07, about 20:17 Paris. A live check with a deposit signed by a real wallet extension is pending.
- **Abuse limits that cost no SOL.** An anonymous proof of work on every submission, an on-chain reservation of the notes being spent, and a relayer budget with a stop-loss read from the chain. Backed by: pool-core pow.test.ts, budget.test.ts and precheck.test.ts, and the litesvm reserve.test.ts on the real programs; the adversarial runs on devnet of 2026-10-06 (deployment record, WP10c section C).

## Fees and limits (devnet, set on 2026-10-04)

- Deposit: 1 % of each deposit to the Styx treasury, plus the Solana fee of the deposit (0.000005 SOL, and 0.00000031 SOL for the fixed price since 2026-10-07) and 0.000000469 SOL to the pool's fee pot.
- Payment or withdrawal: 0.00065 SOL from your private balance. The relayer pays the Solana fees.
- At most 10 SOL per payment. Ten deposit sizes, 0.005 to 5 SOL.
- A fresh deposit can be spent once the pool's next checkpoint includes it: one every 750 slots, 179 s at the devnet slot time measured on 2026-10-05 (238.4 ms).

## Measured speed (devnet)

- 30 payments from a funded balance through our hosted worker, 2026-10-06: median 20.0 s, p90 33.0 s, from the click to the landing. This was before the private route was on.
- One payment through the private route, 2026-10-07: 32.5 s.
- Two payouts to fresh Solana addresses, 2026-10-07: 23.3 s and 24.4 s.
- One payment from an empty private balance, one deposit included, 2026-10-07: 134 s. It left 108 s after the click, once a checkpoint held its deposit. The receiver's app showed it 156 s after it landed.

## What changed for v1 users

- The app shows one private balance with Send and Receive. The Shield tab and the fixed amounts are gone.
- Notes of the closed 100, 500 and 1,000 SOL pools cannot move into v2. The Advanced section keeps the recovery tools.
- Subscriptions are parked for deeper work (2026-10-07): new subscriptions are not available, and since about 21:35 Paris the app hides the Subscriptions tab and says so in one line. The parking does not cancel v1 subscriptions already held (founder decision, 2026-10-07), but the app no longer lists them.
- Nothing is lost on chain: a v1 deposit and a v1 withdrawal landed after the v2 upgrade (deployment record, sections 7 and 9d).

## Internal attack test, pass 3 (2026-10-07)

Our own team, not an external auditor, attacked the live devnet traffic from 08:11Z to 17:47Z: 1,222 pool transactions, 159 deposits, 64 cases scored against what we knew to be true, from four viewpoints (receiver, sender, chain observer, our own operator) and with three independent attackers.

- No structural link, no record link and no single party joining a payer and a payee was found, in any viewpoint. Each attacker named the right receiver for 0 of 44 senders.
- The right names the attackers did find (19 of 172, 15 of 192 and 33 of 201 guesses) all came from the accepted residuals below or, from our own operator's viewpoint, from the tie through Helius that existed until 14:44Z, closed since (no IP address reaches Helius, above).
- Accepted residuals, reported apart: a send right after the payer's own deposit can be matched by its time when few people deposited in between (founder decision, point 82); a payment of an amount that few depositors could cover can be matched by its amount (point 87); your own withdrawal can be matched by its time when few others withdraw, even after its wait of at most about 10 minutes (point 84).
- Fixed after it: the deposit shape and the size of sealed requests (above). Their live checks are pending.

## Known limits

- Devnet only. Not externally audited.
- Timing. Sends leave at once. When few people deposited since your deposit, a receiver who knows the amount and the minute could match your payment to your deposit by its time. The app says so before you send; v2 does not protect you against this in quiet periods.
- On devnet, most of the crowd you hide in is our own test wallets.
- The sender of a payment link sees when it is claimed.
- Who sees your IP address: this site, when it relays a payment, a deposit or a chain read; it also sees what is read whenever the worker's read route is unavailable. Helius sees only our servers. Your wallet extension may contact its own servers when it shows you a transaction to sign. Styx runs both the site and the worker, so the private route splits what each server sees only while their logs are never joined; it does not hide you from Styx itself. There is no Tor address yet.
- Your own records are hidden under keys derived from your private balance's random secret. That hiding rests on the hash function: it is computational, not unconditional.
- Amounts. When few depositors could cover the amount you send, the receiver could find you by the amount. The app says so before you send; the send still leaves at once.
- Your own withdrawals. When few others withdraw, a withdrawal to your own wallet that leaves at its limit of about 10 minutes can still be matched by its time. A withdrawal split into standard parts can start up to 2 hours after the click.
- In pass 3, every crowd except two wallets was ours (test wallets), so the cover that real users give each other is untested. Pass 2 saw link claims use 11 to 13 more compute units than payments on two samples; over 20 of each on the real programs the bands overlap (litesvm, 2026-10-07, pool-core wp10f.cu.test.ts), and pass 3 saw payments, links and claims in one band.
- The values your wallet now writes into its own records, under one-time pads, need their own attack test before any mainnet launch.
