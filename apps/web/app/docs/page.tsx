"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useT } from "@/i18n";
import { useWhitepaperPdfAvailable } from "@/lib/whitepaper/pdfFlag";
import { NAV_GROUPS, SPECIAL_TITLE_KEYS, type NavGroupDef } from "@/components/docs/nav";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import StyxShell from "../_styx/StyxShell";
import DocsRail, { type NavItem, type ResolvedGroup } from "./_components/DocsRail";
import DocsPalette, { type SearchItem } from "./_components/DocsPalette";
import "./docs.css";

/**
 * /docs, in the language of the front end Spizz made for Styx (styx-fe,
 * src/docs), 2026-09-30: the chapters down a side column that holds still, one
 * chapter at a time on the paper, its place in the docs as a mono eyebrow,
 * notices and code on ink, points with square marks (filled for what a design
 * does, hollow for what it concedes), the chapters either side as ink cards,
 * then the papers. Our typography and our marks stay: Newsreader, Inter,
 * JetBrains Mono, the cyan seal, amber for what the reader must not miss.
 *
 * The words are the dictionary's (i18n/en.ts, fr.ts), rewritten the same day
 * from the redesign's claims survey (F1 to F45); the code samples below are
 * this file's, and say what the code does today.
 *
 * Load-bearing, kept from the page before: a chapter opens from a rail button
 * named exactly after it; the h1 is the chapter's title; `#<id>-code pre`
 * holds each sample; the architecture chapter keeps "System Architecture" as
 * an h2 and the security chapter "Threat Model" as an h2; the pager buttons
 * are named "Previous <title>" and "Next <title>"; navigation is a state
 * change plus a history.replaceState hash rewrite, so a #hash deep-links.
 */

interface TechSection {
  id: string;
  i18nKey: string;
  detailCount: number;
  codeExample?: string;
  /**
   * i18n key for the badge in the code panel head. Defaults to
   * `docs.footerDevnet`. It used to be the hardcoded English literal "devnet"
   * on every sample, which (a) served French readers an untranslated word where
   * a t() call belongs and (b) claimed a deployment for the one sample whose own
   * body says "NOT SHIPPED. No program is deployed for this". A badge is a
   * claim, so it comes from the entry now.
   */
  statusKey?: string;
  /** A paused app or removed code: the rail marks it hollow. */
  status?: NavItem["status"];
}

const technologies: TechSection[] = [
  {
    id: "stealth-addresses",
    i18nKey: "stealthAddresses",
    detailCount: 8,
    codeExample: `// st:01 addresses: X25519 (ECDH), a fresh one-time address per payment.
const ephemeral = Keypair.generate();
const sharedSecret = x25519(ephemeral.secretKey, recipientPubkey);
const stealthKey = deriveStealthKey(sharedSecret, recipientPubkey);

// st:02 addresses: hybrid key encapsulation (X25519 + ML-KEM-768, FIPS 203).
// Break one half of the key exchange and the other still holds; both keys
// still come from the Ed25519 wallet signature. This covers the address the
// recipient stands behind: the transfer is still signed and paid, in
// Ed25519, by the sender's own wallet.
const { ciphertext, sharedSecret: hybridSecret } =
  mlKem768.encapsulate(recipientMlKemPubkey);
const combinedSecret = hkdf(x25519Secret, hybridSecret);`,
  },
  {
    id: "zk-proofs",
    i18nKey: "zkProofs",
    // 10th detail added 2026-08-06: it states why no bit-level security figure
    // appears here. Deleting the old "124-bit" claim without saying anything
    // would read as an oversight rather than a measurement.
    // Rewritten in close-v1 (audit v1, finding F21): it no longer says the rate
    // the prover achieves was measured lower than the configured one, which
    // was false (the verifier enforces rate 1/16 on every v1 circuit). It now
    // gives what the verifier enforces and points at docs/SECURITY-LEVELS.md,
    // where every figure stands next to its regime.
    detailCount: 10,
    codeExample: `// STARK proof: hash-based, no trusted setup. There is no elliptic curve
// anywhere in the proof system, so Shor has nothing to attack in it.
const starkProof = await starkProver.generateProof(secret);

// Upload proof buffer -> on-chain FRI verifier. A circuit-7 proof from the
// shipped prover was accepted on devnet on 2026-09-23, both phases in one
// transaction: 1,083,301 CU for the transaction (phase 1 889,882 CU,
// phase 2 193,269 CU; packages/stark-prover/deployed-verifier.json)
await submitStarkProof(program, proofBuffer, commitment, circuitId);
// 8 AIRs over the Goldilocks field. DEEP-ALI quotient check at the OOD
// point is implemented (programs/p01_stark_verifier/src/verify.rs:670-673).
// No soundness bit-count is published here: every figure, per circuit and
// with its regime, is computed in docs/SECURITY-LEVELS.md. The one this
// line used to carry came from "queries x log2(blowup)", the conjectured
// formula presented as a bound. Do not reinstate a bit-count without its
// regime.
// Replaces legacy Groth16/BN254 (see "Legacy / Migration History")`,
  },
  {
    id: "shielded-pool",
    i18nKey: "shieldedPool",
    detailCount: 7,
    statusKey: "docs.statusNotOperated",
    codeExample: `// The relayed path as designed, and the phone's v3 withdrawal. The web
// path, circuit 7 with the deployment funding the one-time key, is under
// "Denominated Privacy Pools".
// 1. User generates a STARK proof locally (no remote prover)
const starkProof = await starkProver.generateProof(noteInputs);

// 2. The instant path (p01_liquidity prefund) is disabled. The deployed
//    program pays against a proof buffer it never checks for membership,
//    so it can be drained (audit v1, finding F27); the SDK module that built
//    the call was deleted on 2026-09-23. The proof-buffer rent is fronted in
//    public and comes back when the buffers close.

// 3. Buffer verifies on-chain -> funds release to a one-time
//    recipient. The unshield transaction itself names an ephemeral
//    signer and that one-time recipient, not the user's wallet.
const tx = await unshieldDenominatedStark({ proofBuffer, stealthRecipient });

// WHAT THIS DOES NOT HIDE. On the phone the wallet pre-funds the ephemeral signer
// in a public transfer one hop earlier, so an observer sees
// "wallet -> ephemeral" and then "ephemeral -> one-time recipient" a
// minute apart for a distinctive amount. On the v3 path the unshield
// also republishes the note commitment the DEPOSIT published, so that
// exit is publicly matchable to the deposit (measured on devnet: leaf 16,
// commitment 8901821612542787864, present in both transactions). The v4
// spend (circuit 7, devnet since 2026-08-25) publishes no commitment;
// on the web a funding hop from this deployment replaces the wallet's.`,
  },
  {
    id: "poseidon-hash",
    i18nKey: "poseidonHash",
    detailCount: 5,
    // [close-v1 F24/F53] The hash v1 runs, not the retired Circom
    // `Poseidon(4)` (BN254, t = 5) this sample used to show as current.
    // Pinned by `__tests__/pages/DocsPoseidonTopic.test.tsx`.
    codeExample: `// Poseidon over Goldilocks (p = 2^64 - 2^32 + 1), width t = 3:
// rate 2, capacity 1, x^7 S-box, 30 full rounds. Every live path
// (circuits, on-chain verifier, clients) uses this permutation.
// stark/src/poseidon/mod.rs
pub fn hash2(a: BaseElement, b: BaseElement) -> BaseElement {
    let mut state = [a, b, BaseElement::ZERO];
    permutation_t3(&mut state);
    state[0]
}

// The v3 note commitment is three of these 2-to-1 hashes
// (apps/web/lib/privacy/pool/denominatedPool.ts, createCommitmentV3):
//   nullifier  = hash2(nullifier_preimage, secret)
//   epoch_hash = hash2(deposit_epoch, token_mint)
//   commitment = hash2(nullifier, epoch_hash)
// Since the blinding was randomised, deposit_epoch holds a 63-bit
// blinding (noteBlinding.ts); older notes hold slot / 7200.
// The output is one field element: a 64-bit digest in v1
// (docs/SECURITY-LEVELS.md, finding F2).
// The t = 5 permutation (same file) is unused, and its matrix is not MDS.`,
  },
  {
    id: "merkle-tree",
    i18nKey: "merkleTree",
    detailCount: 5,
    codeExample: `// Merkle proof verification in circuit
for (var i = 0; i < TREE_DEPTH; i++) {
    left = pathIndices[i] == 0 ? current : siblings[i];
    right = pathIndices[i] == 0 ? siblings[i] : current;
    current = Poseidon(left, right);
}
root === computedRoot; // Must match on-chain root`,
  },
  {
    id: "nullifiers",
    i18nKey: "nullifiers",
    detailCount: 5,
    codeExample: `// The nullifier is an input to the commitment, not a hash of it
// (stark/src/air/spend.rs; createCommitmentV3 in the web client).
const nullifier = hash2(nullifierPreimage, secret);
const commitment = hash2(nullifier, hash2(blinding, tokenMint));
// On-chain: a spend initialises the nullifier's PDA, which fails if it
// already exists. In v1 one deposit can still be spent twice, because two
// openings of one commitment carry two nullifiers (finding F2).`,
  },
  {
    id: "solana-integration",
    i18nKey: "solanaIntegration",
    detailCount: 6,
    codeExample: `// Every spend verifies through the custom on-chain FRI verifier (no
// Winterfell dep, Goldilocks field, SHA-256 Merkle commitments). A
// circuit-7 proof from the shipped prover was accepted on devnet on
// 2026-09-23, both phases in one transaction: 1,083,301 CU for the
// transaction, phase 1 889,882 CU, phase 2 193,269 CU.
let positions = fiat_shamir_positions(trace_root, commitment);
for pos in positions {
    verify_merkle_path(proof, pos, trace_root)?;
    verify_poseidon_round(trace_row, round_constants)?;
}

// LEGACY (pre-April 2026, now retired from every spend path).
// BN254 Groth16 pairing via the sol_alt_bn128 syscall. Kept here
// only for historical reference; the code still exists in the
// repo history but no instruction dispatches to it in v1.0.0+.
//
//   let pairing_result = sol_alt_bn128_pairing(&[...]);
//   require!(pairing_result == 1, "Invalid Groth16 proof");`,
  },
  {
    id: "private-relay",
    i18nKey: "privateRelay",
    detailCount: 6,
    statusKey: "docs.statusNotOperated",
    codeExample: `// On-chain relay flow (STARK V3). The program is deployed; no node has
// operated it since 2026-08-28.
//
// WHICH CLIENTS RELAYED. The paused mobile app and extension did, through
// the hosted nodes retired that day. The web app relays exactly
// ONE leg, since 2026-08-21: funding the ephemeral that deposits. The
// wallet pays this deployment in a single signature and the deployment
// funds that key from a separate address, so the deposit transaction
// does not name the buyer. Everything else /app sends is still
// self-submitted from the browser, including the 21 proof-buffer chunk
// transactions of a circuit-7 proof, each under the same ephemeral key
// whose pubkey seeds the buffer PDAs: so the IP still reaches the RPC
// throughout, and this deployment sees the funding request and where it
// came from.
//
// WHAT THE RELAYER HIDES WHEN IT IS USED. The IP address and the outer
// fee payer. Not the signer: the inner transaction is signed with the
// user's key BEFORE it is encrypted to the relayer, so the relayer
// cannot rewrite the signer set and the user's key is still in the
// transaction that lands on chain.
//
// 1. Client generates a STARK proof locally via the WASM prover
//    (no remote prover)
const starkProof = await starkProver.generateProof({
  secret, nullifierPreimage, merklePath, pathIndices,
});

// 2. Upload the proof to a buffer account (measured 2026-09-02: 79,405
//    bytes on the wire for circuit 7, 94,897 for circuit 1) then call
//    the on-chain FRI verifier (no Winterfell dep, custom Goldilocks
//    field, SHA-256 Merkle commitments; a circuit-7 proof from the
//    shipped prover accepted on 2026-09-23, both phases in one
//    transaction: 1,083,301 CU, phase 1 889,882 CU, phase 2 193,269 CU)
await submitStarkProof(program, proofBuffer, circuitId);

// 3. Instruction reads the verified buffer and releases funds to the
//    recipient: on the web a payout address derived for that note (HKDF
//    of one wallet signature, no KEM); the paused apps paid a one-time
//    stealth address
await program.methods.unshieldDenominatedStark(...)
  .accounts({ pool, recipient: payoutAddress, nullifierPda })
  .rpc();
// Legacy snarkjs.groth16 path fully retired. See Migration History`,
  },
  {
    id: "streams-privacy",
    i18nKey: "streamsPrivacy",
    detailCount: 4,
    statusKey: "docs.statusRemoved",
    status: "removed",
    codeExample: `// REMOVED on 2026-09-23. programs/stream and programs/subscription were
// closed on devnet and deleted from this repository, with privacy-sdk's
// stream module, so nothing here runs against a deployed program.
//
// What replaced them: a vault in zk_shielded, opened from a note already
// in the pool (see Subscription Vaults). A merchant lists the vaults that
// pay it with @protocol-01/merchant-sdk:
import { listVaultsForRetailer } from '@protocol-01/merchant-sdk';
const vaults = await listVaultsForRetailer(connection, retailer);`,
  },
  {
    id: "denominated-pools",
    i18nKey: "denominatedPools",
    detailCount: 8,
    codeExample: `// Shield: the deposit is signed by an ephemeral, not by the wallet.
//
// UPDATED 2026-08-21. The wallet no longer funds that ephemeral. It pays
// THIS DEPLOYMENT once (the denomination plus 0.3% protocol plus 1%
// operator, one signature), and the deployment funds the ephemeral from
// a different address it controls. Two transfers, neither naming both
// ends; what still ties them is the amount and the minutes between them.
// (SOL only. USDC deposits still use the wallet directly: the ephemeral
// has no funded token account.)
//
// 1 SOL is the only denomination open to deposits: 0.1 is closed by
// policy so the anonymity set stops splitting, and 10 and above are over
// the relay's ceiling.
const stealthKp = deriveStealthSigner(wallet, timestamp);
await payDeployment(wallet, till, feeWallet, 1); // <- public: wallet -> deployment
await relayToBuyer(paymentSignature, stealthKp.publicKey); // deployment -> ephemeral
await program.methods.shieldDenominated(commitment, epoch)
  .accounts({ pool, depositor: stealthKp.publicKey })
  .signers([stealthKp]).rpc();

// Unshield: ephemeral signer + a one-time recipient.
// The wallet is not the signer, the fee payer, or the payee of THIS
// transaction: on the web the deployment's float funds the one-time key
// (the phone app still pre-funds it from the wallet), and the withdrawal
// refuses to pay the depositing wallet, so the funds land on a derived
// payout address the user moves on separately, when they choose to.
const signer = deriveEphemeralSigner();
const recipient = derivePayoutAddress(root, pool, leafIndex); // per-note
await program.methods.unshieldDenominatedStark(starkProof)
  .accounts({ pool, recipient: recipient.address, nullifierPda })
  .signers([signer]).rpc();

// Deposit and withdrawal are NOT unlinkable from the phone: the v3
// withdrawal publishes the same note commitment the deposit published,
// so the two are publicly matchable by anyone. Fixed denominations remove
// the amount as a distinguisher; they do not break that link. The mobile
// client also sweeps the one-time recipient to the wallet a few seconds
// later, which is a convenience, not decorrelation. The web app spends
// the note on circuit 7 instead, which publishes no commitment; the
// deployment that issued a note still knows it.`,
  },
  {
    id: "zkspl",
    i18nKey: "zkspl",
    detailCount: 7,
    statusKey: "docs.statusRemoved",
    status: "removed",
    codeExample: `// REMOVED. p01_zkspl was never deployed, and its source was deleted from
// this repository on 2026-09-23. Kept for reference: zkspl-sdk 0.1.3 on
// npm describes a design the program never enforced (audit F46).
// Confidential deposit: public tokens become hidden balance
const oldCommitment = poseidon([0, salt, owner, mint]);
const newCommitment = poseidon([amount, newSalt, owner, mint]);
const { proof } = await prover.prove({
  old_balance: 0, new_balance: amount,
  public_credit: amount, public_debit: 0,
  private_credit: 0, private_debit: 0,
  old_salt: salt, new_salt: newSalt
});

// Confidential transfer: sender and recipient balances stay hidden
// Amount commitment links the two operations cryptographically
const amountCommitment = poseidon([transferAmount, amountSalt]);`,
  },
  {
    id: "subscription-vaults",
    i18nKey: "subscriptionVaults",
    detailCount: 6,
    codeExample: `// The v3 instruction, proved with C1 + C3, as the paused phone app sends
// it. The web app sends subscribe_private_stark_v4, proved with circuit 7.
//
// The subscriber opens the vault, funded from a note already in the
// denominated pool. There is no retailer-side init and no wallet-keyed
// variant: the vault PDA is seeded on subscriberCommitment, so the
// address does not name the payer. That commitment is a caller-supplied
// label, NOT proof-bound on chain, the client is what keeps a wallet
// pubkey out of it.
await program.methods.subscribePrivateStark(
  nullifier,             // [u8;32] spends the funding note
  merkleRoot,            // [u8;32] pool root the note is proven against
  minEpoch,              // u64
  subscriberCommitment,  // [u8;32] PDA seed, never the wallet
  rate,                  // u64 per-period amount
  intervalSlots,         // u64 slots between periods
  vkHashSubscriber,      // [u8;32]
  starkCommitment,       // u64
  licenseCommitment      // Option<[u8;32]>, or null, LAST arg
).accounts({
  payer, retailer, vault, denominatedPool, merkleTree,
  nullifierRecord, c1ProofBuffer, c3ProofBuffer, systemProgram,
}).rpc();

// Anyone can push the claim, the program pays vault.retailer and
// nobody else, so no signature from the merchant is required.
await program.methods.claimPeriod()
  .accounts({ retailer, vault, systemProgram })
  .rpc();`,
  },
  {
    id: "p2p-sharing",
    i18nKey: "p2pSharing",
    detailCount: 6,
    statusKey: "docs.statusPaused",
    status: "paused",
    codeExample: `// The paused mobile app.
// BLE: Sender (central) connects to receiver (peripheral)
// 1. ECDH key exchange
const sharedKey = x25519(senderPrivateKey, receiverPublicKey);

// 2. Encrypt note data
const encrypted = nacl.box(noteJSON, nonce, sharedKey);

// 3. Fragment and send over BLE characteristics
await bleTransport.sendFragmented(encrypted, characteristicUUID);

// NFC: Sender emulates tag via HCE
// Receiver taps phone, then APDU: SELECT -> GET LENGTH -> GET DATA
// Data encrypted with nacl.secretbox(noteJSON, nonce, pinDerivedKey)`,
  },
  {
    id: "client-sdk",
    i18nKey: "clientSdk",
    // 8 -> 10: the arcium-sdk entry was replaced by stark-prover, and the two
    // packages the list never had (privacy-sdk, merchant-sdk) were added.
    detailCount: 10,
    codeExample: `// === @protocol-01/merchant-sdk: v1 subscriptions, frozen ===
import { fetchAllServices } from '@protocol-01/merchant-sdk';
const services = await fetchAllServices(connection);  // the merchants a vault can pay

// privacy-sdk, specter-sdk and p01-js were retired on 2026-10-16: v1 only
// and no longer maintained. They stay on npm as published, but their source
// was deleted from this repository and no Styx client imports them, so this
// sample does not either.

// zk-sdk, zkspl-sdk and privacy-toolkit stay on npm as published, but their
// source was deleted from this repository on 2026-09-23 and no Styx client
// imports them, so this sample does not either. privacy-toolkit was BN254
// Poseidon from the earlier Groth16 design, not the pool hash: the Styx pool
// and its STARK proofs use Poseidon over Goldilocks.

// === @protocol-01/auth-sdk: Auth Integration ===
import { P01AuthClient } from '@protocol-01/auth-sdk';

// === @protocol-01/rpc-config: RPC Infrastructure ===
import { RpcConnectionManager } from '@protocol-01/rpc-config';
const rpc = new RpcConnectionManager({ cluster: 'devnet' });
const conn = await rpc.checkHealthWithFailover(); // first healthy endpoint of the chain
// After a failed call, rpc.handleError(error) moves to the next endpoint on
// a 429, a 502, a 503 or a failed fetch; nothing switches by itself.`,
  },
  {
    id: "auto-shield",
    i18nKey: "autoShield",
    detailCount: 7,
    statusKey: "docs.statusPaused",
    status: "paused",
    codeExample: `// Auto-Shield flow (autonomous runner, in the paused mobile app)
// 1. User opens Receive, a stealth address is generated
const seed = hmac(sha256, viewingSecretKey, "p01_auto_receive_42");
const keypair = Keypair.fromSeed(seed);
// Display keypair.publicKey as QR code

// 2. Sender sends SOL to the stealth address (any wallet)
// 3. Runner detects funds and auto-shields
const balance = await connection.getBalance(stealthAddress);
if (balance > MIN_THRESHOLD) {
  await shield(pool, progressCb, undefined, keypair);
  // The deposit is signed by the stealth keypair, so the main wallet is
  // not the depositor on this path. It is only absent while the funds
  // never touch it: the wallet still appears the moment it tops the
  // stealth address up, and the later withdrawal republishes this
  // deposit's commitment either way.
}`,
  },
  {
    id: "stealth-meta-addresses",
    i18nKey: "stealthMetaAddresses",
    detailCount: 7,
    statusKey: "docs.statusPaused",
    status: "paused",
    codeExample: `// The paused mobile app's screens (the web app's Send takes st:02 too).
// Receiver: share meta-address
const keys = await getOrCreateStealthKeys();
const metaAddress = createMetaAddress(keys);
// yields "st:012u2trSt1XytE271..."

// Sender: Private Send auto-derives stealth destination
if (isMetaAddress(destination)) {
  const stealth = deriveStealthForRecipient(destination);
  finalDestination = stealth.address;
  // The RECEIVER is hidden: the payee on-chain is a fresh one-time
  // address that nothing links back to the meta-address.
  // The SENDER is not. The transfer is signed and fee-paid by the
  // sender's own wallet, so the sender and the amount are both public.
}`,
  },
  {
    id: "note-splitting",
    i18nKey: "noteSplitting",
    detailCount: 7,
    statusKey: "docs.statusPaused",
    status: "paused",
    codeExample: `// No client emits a split today: 0.1 SOL is closed to deposits by
// policy, and splitNote() lives in the paused mobile app. For reference:
// Split 1 SOL into 10 notes of 0.1 SOL
const result = await splitNote(
  sourcePool,  // 1 SOL pool
  targetPool,  // 0.1 SOL pool
  receipt,     // Source note receipt
  10,          // Number of outputs
  outputSecrets,
  proofGenerator,
);
// yields 10 new notes in the 0.1 SOL pool`,
  },
  {
    id: "privacy-router",
    i18nKey: "privacyRouter",
    detailCount: 8,
    statusKey: "docs.statusPaused",
    status: "paused",
    codeExample: `// Start a Paranoid-level private send (the paused mobile app)
const route = await startPrivateRoute({
  amount: 0.1,
  destination: "7gWpzSZA...",
  privacyLevel: 5, // Paranoid
  spendingKeyHash,
});
// 14 hops over ~2 days
// Shield -> Unshield -> Reshield -> ... -> Final delivery
// Each hop uses a different stealth address
//
// What the hops buy today is time and address churn, NOT an unlinkable
// path: a v3 unshield republishes the commitment of the deposit it
// spends, so each such hop can be matched to the one before it by
// commitment alone. A circuit 7 hop publishes none, and its fee payer is
// still one public transfer from whoever funded it.`,
  },
  {
    id: "ai-agent",
    i18nKey: "aiAgent",
    // The per-category counts used to sum to 49 against a headline of 56: the
    // web, price, clipboard and datetime tools had no category. They do now,
    // and the thirteen categories add up to the 56 in AGENT_TOOLS.
    detailCount: 15,
    statusKey: "docs.statusRemoved",
    status: "removed",
    codeExample: `// REMOVED on 2026-09-13, kept for reference.
// User: "What's my balance and shield 0.1 SOL"
// Agent calls tools:
const balance = await executeTool("wallet_balance", {});
// yields { sol: "3.69", usd: "$520.13" }

// Agent responds and calls shield tool:
await executeTool("privacy_shield", { amount: 0.1 });
// Redirects to Privacy -> Shield screen`,
  },
  {
    id: "migration-history",
    i18nKey: "migrationHistory",
    detailCount: 6,
    statusKey: "docs.statusHistory",
    codeExample: `// BEFORE: Groth16 / BN254 (retired April 2026)
// const { proof } = await snarkjs.groth16.fullProve(
//   inputs, "transfer.wasm", "transfer.zkey"
// );
// BN254 pairings (Shor-vulnerable), 30 MB .ptau trusted setup,
// snarkjs + circomlib runtime, alt_bn128 syscalls

// AFTER: Winterfell STARKs over Goldilocks (current)
const proof = await starkProver.generateProof(secret);
// Hash-based: SHA-256 for the Merkle commitments and the transcript,
// Poseidon inside the circuits (Blake3 was tried and dropped). No trusted
// setup, custom on-chain FRI verifier, 8 AIRs (one per accepted circuit id); proofs measured
// 2026-09-12 at 74,365 bytes (subscriber ownership) to 95,777 (balance
// proof), docs/BENCHMARK-2026-09-13.md §6`,
  },
];

/**
 * Circuit ids the deployed verifier accepts, counted from the source of truth:
 * `get_circuit_config` in programs/p01_stark_verifier/src/compact_proof.rs maps
 * 0..=7 (7 = spend, added 2026-08-25) and returns None above that;
 * `boundary_assertions_reject_unknown_circuit` pins the rejection of unknown ids.
 * One AIR module each in stark/src/air/.
 */
const STARK_CIRCUIT_COUNT = 8;

/** Circuits the shipped prover exports: C0, C1, C3, C6, C7 (README, "Circuits the product uses"). */
const SHIPPED_PROVER_CIRCUITS = 5;

/**
 * Programs the product path calls, the four the repository declares
 * (README, Architecture; docs/CLAIMS.md K133): p01_stark_verifier, zk_shielded,
 * p01_registry, p01_relayer.
 */
const LIVE_PROGRAM_COUNT = 4;

/**
 * Packages under packages/ (2026-10-16): stark-prover, merchant-sdk, auth-sdk,
 * rpc-config, pay-core and pool-core; the last two were never published.
 * privacy-sdk, specter-sdk and p01-js were deleted on 2026-10-16 (8 until then,
 * README tree 2026-09-23). The "11 SDKs on npm" and the "20 modules" that
 * stood here had no source (claims survey F3).
 */
const REPO_PACKAGE_COUNT = 6;

/**
 * The stack, layer by layer, as Spizz drew it: the layer's name down the left,
 * its parts as ruled cells beside it, the note of each part under its name.
 *
 * What the stack lists is what runs or is deployed, and each paused or
 * off-path part says so in its own note (claims survey F4 to F13): the AI
 * agent (removed 2026-09-13), zkSPL (never deployed, deleted), the quantum
 * vault (closed 2026-09-13), the bundler and the crank (no program behind
 * them) and the separate stream and subscription programs (closed and deleted
 * 2026-09-23) left it; the period claim is the instruction anyone can send.
 */
const docsArchLayers = [
  {
    nameKey: "docs.layerClient",
    noteKey: "docs.layerClientNote",
    nodes: [
      { labelKey: "docs.nodeWebApp", subKey: "docs.nodeWebSub" },
      { labelKey: "docs.nodeMobileApp", subKey: "docs.nodeMobileSub", paused: true },
      { labelKey: "docs.nodeExtension", subKey: "docs.nodeExtensionSub", paused: true },
    ],
  },
  {
    nameKey: "docs.layerPrivacy",
    nodes: [
      { labelKey: "docs.nodeMetaAddr", subKey: "docs.nodeMetaAddrSub" },
      { labelKey: "docs.nodeAutoShield", subKey: "docs.nodeAutoShieldSub", paused: true },
      { labelKey: "docs.nodePrivacyRouter", subKey: "docs.nodePrivacyRouterSub", paused: true },
    ],
  },
  {
    nameKey: "docs.layerSdk",
    // The four published @protocol-01 packages whose source is in this
    // repository and that are part of the current stack. Also on npm but NOT
    // here: arcium-sdk (Arcium was removed from the protocol on 2026-07-17,
    // same reason the MPC node was dropped from the protocol layer below),
    // zk-sdk, zkspl-sdk and privacy-toolkit (source deleted on 2026-09-23), and
    // privacy-sdk, specter-sdk and p01-js (retired, source deleted on
    // 2026-10-16); no Styx client imports them. Their i18n keys stay for the
    // clientSdk topic.
    nodes: [
      { labelKey: "docs.nodeStarkProver", subKey: "docs.nodeStarkProverSub" },
      { labelKey: "docs.nodeMerchantSdk", subKey: "docs.nodeMerchantSdkSub" },
      { labelKey: "docs.nodeAuthSdk", subKey: "docs.nodeAuthSub" },
      { labelKey: "docs.nodeRpcConfig", subKey: "docs.nodeRpcSub" },
    ],
  },
  {
    nameKey: "docs.layerProtocol",
    nodes: [
      { labelKey: "docs.nodeStealth", subKey: "docs.nodeStealthSub" },
      { labelKey: "docs.nodeShielded", subKey: "docs.nodeShieldedSub" },
      { labelKey: "docs.nodeDenominated", subKey: "docs.nodeDenominatedSub" },
      { labelKey: "docs.nodePayments", subKey: "docs.nodePaymentsSub" },
      { labelKey: "docs.nodeNoteSplit", subKey: "docs.nodeNoteSplitSub", paused: true },
      // "MPC / Arcium Cerberus" node removed 2026-07-27, Arcium is not part of
      // this protocol any more. See the note on `guarantees` in SecurityTopic.
    ],
  },
  {
    nameKey: "docs.layerVerification",
    nodes: [
      { labelKey: "docs.nodeStarkVerifier", subKey: "docs.nodeStarkSub" },
      { labelKey: "docs.nodeCrank", subKey: "docs.nodeCrankSub" },
      { labelKey: "docs.nodeOnChainRelayer", subKey: "docs.nodeRelayerSub", paused: true },
    ],
  },
  {
    nameKey: "docs.layerSolana",
    nodes: [
      { labelKey: "docs.nodePrograms", subKey: "docs.nodeProgramsSub" },
      { labelKey: "docs.nodeSplTokens", subKey: "docs.nodeSplSub" },
      { labelKey: "docs.nodeZkVerif", subKey: "docs.nodeZkVerifSub" },
    ],
  },
];

type T = (key: string) => string;

/**
 * The v2 chapter (docs essentials, 2026-10-07), with the v2 switch on: first in the rail until 2026-11-30, second
 * since, after the V1 envelopes chapter (D73: v2 parked in the docs). The status, what the app does
 * today (founder point 82: sends leave at once; own withdrawals keep their guard), the dated figures, the two programs
 * v2 runs on, how it is built with the post-quantum claim scoped, using Styx with Tor Browser (2026-10-15), the five
 * limits of the v2 app, and the changelog.
 * Off, the docs are today's v1 chapters only.
 */
const V2_GROUP: NavGroupDef = { labelKey: "v2site.docs.navGroup", ids: ["v2"] };
/**
 * Since 2026-11-30 (founder decisions D72 and D73) the rail opens on V1 fixed envelopes, what runs on devnet, then the
 * v2 chapter, parked, then the v1 chapters. The envelope chapter is short and uses the sources of the README's V1
 * sections; its keys are v2site.envelopeDocs.
 */
const ENVELOPES_GROUP: NavGroupDef = { labelKey: "v2site.envelopeDocs.navGroup", ids: ["envelopes"] };
function navGroups(): NavGroupDef[] {
  return isStyxV2() ? [ENVELOPES_GROUP, V2_GROUP, ...NAV_GROUPS] : NAV_GROUPS;
}

const ENV_WHAT = [1, 2, 3, 4] as const;
const ENV_LIMITS = [1, 2, 3, 4, 5, 6] as const;

function EnvelopesTopic({ t, n, group }: { t: T; n: number; group: string }) {
  return (
    <article className="styx-docs-article" data-testid="docs-envelopes">
      <Eyebrow n={n} group={group} />
      <h1 className="styx-docs-title">{t("v2site.envelopeDocs.title")}</h1>
      <p className="styx-docs-lede">{t("v2site.envelopeDocs.lede")}</p>

      <Admission title={t("v2site.envelopeDocs.statusTitle")}>
        <p>{t("v2site.envelopeDocs.statusBody")}</p>
      </Admission>

      <section id="envelopes-what">
        <h2 className="styx-docs-heading">{t("v2site.envelopeDocs.whatTitle")}</h2>
        <ul className="styx-points styx-docs-points">
          {ENV_WHAT.map((i) => (
            <li key={i}>{t(`v2site.envelopeDocs.what${i}`)}</li>
          ))}
        </ul>
      </section>

      <section id="envelopes-hides">
        <h2 className="styx-docs-heading">{t("v2site.envelopeDocs.hidesTitle")}</h2>
        <ul className="styx-points styx-docs-points">
          <li>{t("v2site.envelopeDocs.hides1")}</li>
        </ul>
      </section>

      {/* What it concedes, hollow marks, as in the v2 chapter. */}
      <section id="envelopes-limits">
        <h2 className="styx-docs-heading">{t("v2site.envelopeDocs.limitsTitle")}</h2>
        <ul className="styx-points styx-points-hollow styx-docs-points">
          {ENV_LIMITS.map((i) => (
            <li key={i}>{t(`v2site.envelopeDocs.limit${i}`)}</li>
          ))}
        </ul>
      </section>

      <p className="styx-docs-lede" id="envelopes-sources">
        {t("v2site.envelopeDocs.sources")}{" "}
        <a href="/enveloppes" className="styx-link">{t("v2site.envelopeDocs.trialLink")}</a>.
      </p>
    </article>
  );
}

function envelopePassages(t: T): string[] {
  return [
    t("v2site.envelopeDocs.lede"),
    t("v2site.envelopeDocs.statusBody"),
    ...ENV_WHAT.map((i) => t(`v2site.envelopeDocs.what${i}`)),
    t("v2site.envelopeDocs.hides1"),
    ...ENV_LIMITS.map((i) => t(`v2site.envelopeDocs.limit${i}`)),
    t("v2site.envelopeDocs.sources"),
  ];
}

/** The devnet programs v2 runs on (WP10-DEPLOY sections 3 and 5; read executable on 2026-10-07, slot 508,483,072). */
const V2_PROGRAMS = [
  { id: "GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c", labelKey: "v2site.docs.poolLabel", noteKey: "v2site.docs.poolNote" },
  { id: "DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN", labelKey: "v2site.docs.verifierLabel", noteKey: "v2site.docs.verifierNote" },
];
/** Each figure is set in the pool's config or measured on devnet; its note says which, and when. */
const V2_FIGURES = ["deposit", "depositFee", "payFee", "cap", "fresh", "speed"] as const;
const V2_TODAY = [1, 2, 3, 4, 5, 6, 7, 8] as const;
const V2_BUILT = [1, 2, 3, 4, 5] as const;
/** Route 2, Tor Browser (founder picks 2026-10-14 and 15; figures from tor-test-2026-10-14 tortest and torctl). */
const V2_TOR = [1, 2, 3, 4, 5, 6, 7, 8] as const;
const V2_LIMITS = [1, 2, 3, 4, 5] as const;

function V2Topic({ t, n, group }: { t: T; n: number; group: string }) {
  return (
    <article className="styx-docs-article" data-testid="docs-v2">
      <Eyebrow n={n} group={group} />
      <h1 className="styx-docs-title">{t("v2site.docs.title")}</h1>
      <p className="styx-docs-lede">{t("v2site.docs.lede")}</p>

      <Admission title={t("v2site.docs.statusTitle")}>
        <p>{t("v2site.docs.statusBody")}</p>
      </Admission>

      <section id="v2-today">
        <h2 className="styx-docs-heading">{t("v2site.docs.todayTitle")}</h2>
        <ul className="styx-points styx-docs-points">
          {V2_TODAY.map((i) => (
            <li key={i}>{t(`v2site.docs.today${i}`)}</li>
          ))}
        </ul>
      </section>

      <section id="v2-figures">
        <h2 className="styx-docs-heading">{t("v2site.docs.figuresTitle")}</h2>
        <dl className="styx-docs-stats">
          {V2_FIGURES.map((k) => (
            <div key={k}>
              <dt className="styx-overline">{t(`v2site.docs.${k}Label`)}</dt>
              <dd className="styx-docs-stat-value">{t(`v2site.docs.${k}Value`)}</dd>
              <dd className="styx-docs-stat-source">{t(`v2site.docs.${k}Note`)}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section id="v2-programs">
        <h2 className="styx-docs-heading">{t("v2site.docs.programsTitle")}</h2>
        <ul className="styx-points styx-docs-points">
          {V2_PROGRAMS.map((p) => (
            <li key={p.id}>
              {t(p.labelKey)}:{" "}
              <a
                href={`https://explorer.solana.com/address/${p.id}?cluster=devnet`}
                target="_blank"
                rel="noopener noreferrer"
                className="styx-link"
                style={{ wordBreak: "break-all" }}
              >
                <code>{p.id}</code>
              </a>
              . {t(p.noteKey)}
            </li>
          ))}
        </ul>
      </section>

      <section id="v2-built">
        <h2 className="styx-docs-heading">{t("v2site.docs.builtTitle")}</h2>
        <ul className="styx-points styx-docs-points">
          {V2_BUILT.map((i) => (
            <li key={i}>{t(`v2site.docs.built${i}`)}</li>
          ))}
        </ul>
      </section>

      <section id="v2-tor">
        <h2 className="styx-docs-heading">{t("v2site.docs.torTitle")}</h2>
        <ul className="styx-points styx-docs-points">
          {V2_TOR.map((i) => (
            <li key={i}>{t(`v2site.docs.tor${i}`)}</li>
          ))}
        </ul>
      </section>

      {/* What it concedes, hollow marks, in the app's own five limits (i18n v2.page.limit*). */}
      <section id="v2-limits">
        <h2 className="styx-docs-heading">{t("v2site.docs.limitsTitle")}</h2>
        <ul className="styx-points styx-points-hollow styx-docs-points">
          {V2_LIMITS.map((i) => (
            <li key={i}>
              <strong>{t(`v2.page.limit${i}Title`)}.</strong> {t(`v2.page.limit${i}Body`)}
            </li>
          ))}
        </ul>
      </section>

      <p className="styx-docs-lede" id="v2-changelog">
        {t("v2site.docs.changelogLead")}{" "}
        <a href="/changelog" className="styx-link">{t("v2site.docs.changelogLink")}</a>.
      </p>
    </article>
  );
}

function v2Passages(t: T): string[] {
  return [
    t("v2site.docs.lede"),
    t("v2site.docs.statusBody"),
    ...V2_TODAY.map((i) => t(`v2site.docs.today${i}`)),
    ...V2_FIGURES.flatMap((k) => [t(`v2site.docs.${k}Label`), t(`v2site.docs.${k}Value`), t(`v2site.docs.${k}Note`)]),
    ...V2_PROGRAMS.flatMap((p) => [t(p.labelKey), p.id, t(p.noteKey)]),
    ...V2_BUILT.map((i) => t(`v2site.docs.built${i}`)),
    t("v2site.docs.torTitle"),
    ...V2_TOR.map((i) => t(`v2site.docs.tor${i}`)),
    ...V2_LIMITS.flatMap((i) => [t(`v2.page.limit${i}Title`), t(`v2.page.limit${i}Body`)]),
  ];
}

/** A chapter's place in the docs: its number and its group, in mono. */
function Eyebrow({ n, group }: { n: number; group: string }) {
  return (
    <p className="styx-eyebrow styx-docs-eyebrow">
      <span>{String(n).padStart(2, "0")}</span>
      <span>{group}</span>
    </p>
  );
}

/** What the reader must not miss, on ink with its label in amber. */
function Admission({ title, children }: { title: string; children: ReactNode }) {
  return (
    <aside className="styx-notice styx-docs-notice">
      <p className="styx-notice-label styx-docs-notice-label">{title}</p>
      {children}
    </aside>
  );
}

function ArchitectureDiagram({ t }: { t: T }) {
  return (
    <figure className="styx-docs-stack">
      {/* "Protocol Stack" is the panel's own name; the h2 above it is
          "System Architecture", so neither repeats the other. */}
      <figcaption className="styx-overline">{t("docs.archSubtitle")}</figcaption>
      {docsArchLayers.map((layer) => (
        <div key={layer.nameKey} className="styx-docs-stack-layer">
          <p className="styx-overline">{t(layer.nameKey)}</p>
          <div>
            <ul>
              {layer.nodes.map((node) => (
                <li key={node.labelKey} data-paused={"paused" in node && node.paused ? "true" : undefined}>
                  <span className="styx-docs-stack-part">{t(node.labelKey)}</span>
                  <span className="styx-docs-stack-note">{t(node.subKey)}</span>
                </li>
              ))}
            </ul>
            {"noteKey" in layer && layer.noteKey ? (
              <p className="styx-docs-stack-layer-note">{t(layer.noteKey)}</p>
            ) : null}
          </div>
        </div>
      ))}
      <p className="styx-docs-stack-footer">
        <span>{t("docs.archEncrypted")}</span>
        <span className="styx-chip">{t("docs.archFlow")}</span>
      </p>
    </figure>
  );
}

function CodeSample({ id, code, badge }: { id: string; code: string; badge: string }) {
  return (
    <div className="styx-code-panel styx-docs-code">
      <div className="styx-code-head">
        <span>{id}</span>
        <span className="styx-chip">{badge}</span>
      </div>
      {/* The <pre> inside `#<id>-code` is load-bearing: the docs test suite
          reads every sample through `#<id>-code pre`. Focusable, so a keyboard
          can scroll a long line sideways. */}
      <pre className="styx-code" tabIndex={0}>
        {code}
      </pre>
    </div>
  );
}

// A single technology rendered as a full docs chapter.
function TechTopic({ tech, t, n, group }: { tech: TechSection; t: T; n: number; group: string }) {
  const title = t(`docs.sections.${tech.i18nKey}.title`);
  const description = t(`docs.sections.${tech.i18nKey}.desc`);
  const details = Array.from({ length: tech.detailCount }, (_, i) =>
    t(`docs.sections.${tech.i18nKey}.detail${i + 1}`),
  );

  return (
    <article className="styx-docs-article">
      <Eyebrow n={n} group={group} />
      <h1 className="styx-docs-title">{title}</h1>
      <section id={`${tech.id}-overview`}>
        <p className="styx-docs-lede">{description}</p>
      </section>

      <section id={`${tech.id}-features`}>
        <h2 className="styx-docs-heading">{t("docs.keyFeatures")}</h2>
        <ul className="styx-points styx-docs-points">
          {details.map((detail, i) => (
            <li key={i}>{detail}</li>
          ))}
        </ul>
      </section>

      {tech.codeExample && (
        <section id={`${tech.id}-code`}>
          <h2 className="styx-docs-heading">{t("docs.codeExample")}</h2>
          <CodeSample id={tech.id} code={tech.codeExample} badge={t(tech.statusKey ?? "docs.footerDevnet")} />
        </section>
      )}
    </article>
  );
}

function ArchitectureTopic({ t, n, group }: { t: T; n: number; group: string }) {
  const stats = [
    { label: t("docs.statCircuits"), value: STARK_CIRCUIT_COUNT, source: t("docs.statCircuitsSource") },
    { label: t("docs.statProver"), value: SHIPPED_PROVER_CIRCUITS, source: t("docs.statProverSource") },
    { label: t("docs.statPrograms"), value: LIVE_PROGRAM_COUNT, source: t("docs.statProgramsSource") },
    { label: t("docs.statSdks"), value: REPO_PACKAGE_COUNT, source: t("docs.statSdksSource") },
  ];
  return (
    <article className="styx-docs-article">
      <Eyebrow n={n} group={group} />
      <h1 className="styx-docs-title">
        {t("docs.heroTitle1")} {t("docs.heroTitle2")}
      </h1>
      <p className="styx-docs-lede">{t("docs.heroSubtitle")}</p>

      {/* The one thing a reader of these pages must not miss, first: devnet,
          no external audit, and what the pool does and does not cover. Every
          word is a dictionary key, so French readers get it in French. */}
      <Admission title={t("docs.footerDevnet")}>
        <p>{t("docs.footerDisclaimer")}</p>
        <p>{t("docs.sections.denominatedPools.desc")}</p>
      </Admission>

      {/* Every figure with where it is read from; see the constants above. */}
      <dl className="styx-docs-stats">
        {stats.map((s) => (
          <div key={s.label}>
            <dt className="styx-overline">{s.label}</dt>
            <dd className="styx-docs-stat-value">{s.value}</dd>
            <dd className="styx-docs-stat-source">{s.source}</dd>
          </div>
        ))}
      </dl>

      <section id="architecture-diagram">
        <h2 className="styx-docs-heading">{t("docs.archSectionTitle")}</h2>
        <ArchitectureDiagram t={t} />
      </section>
    </article>
  );
}

function SecurityTopic({ t, n, group }: { t: T; n: number; group: string }) {
  // 'threatPatterns' and 'threatBalance' stay out: they were written when
  // every withdrawal republished its deposit's commitment, which a web
  // withdrawal no longer does. The three unlinkability absolutes removed on
  // 2026-08-04 stay removed. What the threat card lists now, each a concession
  // (hollow mark): what an observer still pairs, what the amounts reveal,
  // what the issuer knows, the forgery floor and the audit status (claims
  // survey F39 and F42).
  const threats = ["threatObservers", "threatAmounts", "threatIssuer", "threatForgery", "threatAudit"];
  // 'guaranteeMpc' removed 2026-07-27: it published "MPC threshold: 1-of-N honest
  // node via Arcium Cerberus protocol" as a SECURITY GUARANTEE. Arcium was removed
  // from the protocol (privacy-sdk 1.0.2 dropped the mpc module), so nothing
  // delivered that guarantee. Do not reinstate without a deployed MPC path.
  // Filled mark: what holds; hollow: what does not.
  const guarantees: { key: string; holds: boolean }[] = [
    { key: "guaranteeSound", holds: true },
    { key: "guaranteeComplete", holds: true },
    { key: "guaranteeZk", holds: false },
    { key: "guaranteeNoDouble", holds: false },
  ];
  const harden = [
    ["hardenSpendingKey", "hardenPin", "hardenLockout"],
    ["hardenSecureStore", "hardenClipboard", "hardenBlur"],
    ["hardenBackup", "hardenBiometric", "hardenLockScreen"],
  ];
  return (
    <article className="styx-docs-article">
      <Eyebrow n={n} group={group} />
      <h1 className="styx-docs-title">{t("docs.securityTitle")}</h1>

      <Admission title={`${t("docs.footerBeta")} · ${t("docs.footerDevnet")}`}>
        <p>{t("docs.footerDisclaimer")}</p>
      </Admission>

      <div id="security-model" className="styx-docs-cards">
        <section className="styx-docs-card">
          <h2 className="styx-overline">{t("docs.threatModel")}</h2>
          <ul className="styx-points styx-points-hollow styx-docs-points">
            {threats.map((k) => (
              <li key={k}>{t(`docs.${k}`)}</li>
            ))}
          </ul>
        </section>
        <section className="styx-docs-card">
          <h2 className="styx-overline">{t("docs.guarantees")}</h2>
          <ul className="styx-points styx-docs-points">
            {guarantees.map(({ key, holds }) => (
              <li key={key} data-mark={holds ? undefined : "hollow"}>
                {t(`docs.${key}`)}
              </li>
            ))}
          </ul>
        </section>
      </div>

      <section id="security-hardening" className="styx-ink styx-docs-panel">
        <h2 className="styx-overline">{t("docs.securityHardening")}</h2>
        <div className="styx-docs-panel-groups">
          {harden.map((col, ci) => (
            <ul key={ci} className="styx-points styx-docs-points">
              {col.map((k) => (
                <li key={k}>{t(`docs.${k}`)}</li>
              ))}
            </ul>
          ))}
        </div>
      </section>
    </article>
  );
}

function TopicContent({ id, t, n, group }: { id: string; t: T; n: number; group: string }) {
  if (id === "envelopes") return <EnvelopesTopic t={t} n={n} group={group} />;
  if (id === "v2") return <V2Topic t={t} n={n} group={group} />;
  if (id === "architecture") return <ArchitectureTopic t={t} n={n} group={group} />;
  if (id === "security") return <SecurityTopic t={t} n={n} group={group} />;
  const tech = technologies.find((x) => x.id === id);
  return tech ? <TechTopic tech={tech} t={t} n={n} group={group} /> : null;
}

/** Everything a chapter shows after its title, for the search. */
function chapterPassages(id: string, t: T): string[] {
  if (id === "envelopes") return envelopePassages(t);
  if (id === "v2") return v2Passages(t);
  if (id === "architecture") {
    return [
      t("docs.heroSubtitle"),
      t("docs.footerDisclaimer"),
      t("docs.sections.denominatedPools.desc"),
      t("docs.archSectionTitle"),
      ...docsArchLayers.flatMap((layer) => [
        t(layer.nameKey),
        ...layer.nodes.flatMap((node) => [t(node.labelKey), t(node.subKey)]),
      ]),
    ];
  }
  if (id === "security") {
    return [
      t("docs.footerDisclaimer"),
      ...["threatObservers", "threatAmounts", "threatIssuer", "threatForgery", "threatAudit"].map((k) => t(`docs.${k}`)),
      ...["guaranteeSound", "guaranteeComplete", "guaranteeZk", "guaranteeNoDouble"].map((k) => t(`docs.${k}`)),
    ];
  }
  const tech = technologies.find((x) => x.id === id);
  if (!tech) return [];
  return [
    t(`docs.sections.${tech.i18nKey}.desc`),
    ...Array.from({ length: tech.detailCount }, (_, i) => t(`docs.sections.${tech.i18nKey}.detail${i + 1}`)),
    tech.codeExample ?? "",
  ];
}

function DocsBody({ t }: { t: T }) {
  // The rail with the envelope and v2 chapters ahead when the switch is on; the order drives the pager and the hash links.
  const NAV = navGroups();
  const TOPIC_ORDER = NAV.flatMap((g) => g.ids);
  const [activeId, setActiveId] = useState<string>(TOPIC_ORDER[0]);
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  const titleFor = (id: string): string => {
    if (id === "envelopes") return t("v2site.envelopeDocs.title");
    if (id === "v2") return t("v2site.docs.title");
    if (SPECIAL_TITLE_KEYS[id]) return t(SPECIAL_TITLE_KEYS[id]);
    const tech = technologies.find((x) => x.id === id);
    return tech ? t(`docs.sections.${tech.i18nKey}.title`) : id;
  };

  const groupOf = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of NAV) for (const id of g.ids) map.set(id, t(g.labelKey));
    return map;
  }, [t]);

  const groups: ResolvedGroup[] = useMemo(
    () =>
      NAV.map((g) => ({
        label: t(g.labelKey),
        items: g.ids.map((id) => ({
          id,
          title: titleFor(id),
          status: technologies.find((x) => x.id === id)?.status,
        })),
      })),
    [t],
  );

  const searchItems: SearchItem[] = useMemo(
    () =>
      NAV.flatMap((g) =>
        g.ids.map((id) => ({ id, title: titleFor(id), group: t(g.labelKey), passages: chapterPassages(id, t) })),
      ),
    [t],
  );

  // Open the topic the URL hash names: on first load (a deep link), and when
  // the hash changes afterwards (a link to #<topic> followed on the page, or
  // the browser's back button over two hashes).
  useEffect(() => {
    const open = () => {
      const h = window.location.hash.replace("#", "");
      if (h && TOPIC_ORDER.includes(h)) setActiveId(h);
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, []);

  // Ctrl/Cmd+K toggles search; the browser takes it for its own search box
  // unless the page claims it first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const go = (id: string) => {
    setActiveId(id);
    setNavOpen(false);
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", `#${id}`);
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  };

  const idx = TOPIC_ORDER.indexOf(activeId);
  const prevId = idx > 0 ? TOPIC_ORDER[idx - 1] : null;
  const nextId = idx >= 0 && idx < TOPIC_ORDER.length - 1 ? TOPIC_ORDER[idx + 1] : null;

  return (
    <div className="styx-docs">
      {/* The side bands of the calm river (MastWaves, pattern 3) framed this page until 2026-10-19
          (spizz/landing-tweaks). */}
      <div className="styx-docs-body">
        <DocsRail
          groups={groups}
          activeId={activeId}
          onSelect={go}
          open={navOpen}
          onToggle={() => setNavOpen((o) => !o)}
          onOpenSearch={() => setSearchOpen(true)}
          searchLabel={t("docs.searchPlaceholder")}
          searchHint={t("docs.searchHint")}
          menuLabel={t("docs.menu")}
          closeLabel={t("docs.close")}
          navLabel={t("docs.navLabel")}
          legend={t("docs.statusLegend")}
        />

        <div className="styx-docs-main">
          <TopicContent id={activeId} t={t} n={idx + 1} group={groupOf.get(activeId) ?? ""} />

          {/* The chapters either side, as ink cards. Buttons, not links:
              navigation is a state change plus a hash rewrite. Their accessible
              names stay "Previous <title>" / "Next <title>", so an exact-name
              query for a chapter title can only reach the rail. */}
          <nav className="styx-docs-pager" aria-label={t("docs.pagerLabel")}>
            {prevId ? (
              <button type="button" onClick={() => go(prevId)} className="styx-docs-pager-card">
                <span className="styx-overline">{t("docs.previous")}</span>
                <span className="styx-docs-pager-title">{titleFor(prevId)}</span>
              </button>
            ) : null}
            {nextId ? (
              <button
                type="button"
                onClick={() => go(nextId)}
                className="styx-docs-pager-card styx-docs-pager-next"
              >
                <span className="styx-overline">{t("docs.next")}</span>
                <span className="styx-docs-pager-title">{titleFor(nextId)}</span>
              </button>
            ) : null}
          </nav>

          <DocsPapers t={t} />
        </div>
      </div>

      <DocsPalette
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        items={searchItems}
        onSelect={go}
        placeholder={t("docs.searchPlaceholder")}
        emptyLabel={t("docs.searchStatusNone")}
        statusMove={t("docs.searchStatusMove")}
        chaptersLabel={t("docs.searchChapters")}
      />
    </div>
  );
}

/**
 * The papers the design is written up in: the white paper first (web page, and
 * PDF only when the build found one printed from this exact paper), then the
 * design document, dated by the day it was re-rendered (its PDF metadata and
 * commit 8a102467), not by a revision month nobody could check (claims survey
 * F45). FROZEN: /protocol-01-design-document.pdf is the real asset at
 * apps/web/public/protocol-01-design-document.pdf; the filename keeps
 * "protocol-01" and the `download` attribute stays.
 */
function DocsPapers({ t }: { t: T }) {
  const whitepaperPdf = useWhitepaperPdfAvailable();
  return (
    <section className="styx-docs-papers" aria-labelledby="styx-docs-papers-title">
      <h2 id="styx-docs-papers-title" className="styx-overline">
        {t("docs.papersTitle")}
      </h2>
      <ul>
        <li>
          <a href="/whitepaper">
            <span className="styx-docs-papers-title">{t("docs.whitepaper")}</span>
            <span className="styx-docs-papers-note">
              {t(whitepaperPdf ? "docs.whitepaperMetaPdf" : "docs.whitepaperMeta")}
            </span>
          </a>
        </li>
        <li>
          <a href="/protocol-01-design-document.pdf" download>
            <span className="styx-docs-papers-title">{t("docs.designDoc")}</span>
            <span className="styx-docs-papers-note">{t("docs.designDocMeta")}</span>
          </a>
        </li>
      </ul>
      <p className="styx-docs-papers-revision">{t("docs.designDocRevision")}</p>
    </section>
  );
}

export default function DocsPage() {
  const t = useT();
  return (
    <StyxShell>
      <DocsBody t={t} />
    </StyxShell>
  );
}
