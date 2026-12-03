// Suppress clippy pedantic lints that pre-date current style across the codebase.
// `unknown_lints` is allowed first so the same list works across rust 1.94 ↔ 1.95
// where some lint names were renamed.
#![allow(unknown_lints)]
#![allow(
    clippy::collapsible_if,
    clippy::derivable_impls,
    clippy::doc_lazy_continuation,
    clippy::doc_overindented_list_items,
    clippy::empty_line_after_doc_comments,
    // Its sibling, and it fires where the other one does not: a `///` block
    // left standing above a DISABLED instruction (the v2 shield and unshield
    // registrations, kept commented rather than deleted) documents nothing, and
    // rust 1.95 reports that as an outer-attribute problem rather than a doc one.
    // MEASURED 2026-08-26: without this, `cargo clippy -p zk_shielded -- -D
    // warnings` -- a CI gate -- exits 101. The doc lines stay as they are: the
    // block is disabled, not deleted, and re-enabling it should restore what it
    // said about itself.
    clippy::empty_line_after_outer_attr,
    clippy::get_first,
    clippy::if_same_then_else,
    clippy::int_plus_one,
    clippy::manual_checked_ops,
    clippy::manual_hash_one,
    clippy::manual_is_multiple_of,
    clippy::manual_range_contains,
    clippy::manual_range_patterns,
    clippy::manual_saturating_arithmetic,
    clippy::manual_unwrap_or,
    clippy::manual_unwrap_or_default,
    clippy::needless_range_loop,
    clippy::should_implement_trait,
    clippy::too_many_arguments
)]

use anchor_lang::prelude::*;

#[cfg(not(feature = "mainnet"))] pub mod compliance;
pub mod errors;
pub mod fee;
#[cfg(not(feature = "mainnet"))] pub mod instructions;
#[cfg(not(feature = "mainnet"))] pub mod state;
#[cfg(not(feature = "mainnet"))] pub mod verifier;
pub mod value_pool;

#[cfg(not(feature = "mainnet"))] use compliance::*;
#[cfg(not(feature = "mainnet"))] use instructions::*;

declare_id!("5oHDafYpAwjBszmUompHeZSh3BEXJfLdSxu9M2kfQcUR");

#[program]
pub mod zk_shielded {
    use super::*;

    /// Initialize a new shielded pool for a specific token
    /// For native SOL, pass System Program ID as token_mint
    #[cfg(not(feature = "mainnet"))] pub fn initialize_pool(
        ctx: Context<InitializePool>,
        vk_hash: [u8; 32],
        token_mint: Pubkey,
    ) -> Result<()> {
        instructions::initialize_pool::handler(ctx, vk_hash, token_mint)
    }

    // === DISABLED: a pool with no exit must not take deposits. ===
    //
    // `unshield` and `transfer` were unregistered above because circuit 5 proves
    // no membership of the notes it spends. That closed the drain and, in the
    // same stroke, made `shield` a one-way door: lamports go into the base
    // ShieldedPool and NOTHING in this program can bring them out again.
    //
    // A drain and a trap are not opposites, they are the same defect seen from
    // either side of the pool, and fixing one without the other just moves who
    // loses the money. So the entrance closes with the exit, and both reopen
    // together when C5 publishes its input commitments.
    //
    // Costs nothing today for the same measured reason as the other two: every
    // client builds `global:shield_stark`, which this program has never had.
    /*
    /// Shield tokens using STARK circuit 6 (merkle_update) — quantum-resistant.
    /// Proves old_root -> new_root given insertion of commitment.
    /// Requires a pre-verified STARK proof buffer from p01_stark_verifier.
    pub fn shield(
        ctx: Context<ShieldStark>,
        commitment: [u8; 32],
        old_root: [u8; 32],
        new_root: [u8; 32],
        amount: u64,
    ) -> Result<()> {
        instructions::shield_stark::handler(ctx, commitment, old_root, new_root, amount)
    }
    */
    // === end DISABLED block (shield registration) ===


    // === DISABLED (circuit-5 only, NO membership proof = unbacked-leaf risk).
    //     Same defect as `unshield` below, same decision, and it should have
    //     been the same commit. ===
    //
    // `transfer` is the OTHER C5 consumer. `transfer_stark.rs` rebuilds the same
    // six-value public-inputs hash - `[nullifier_1, nullifier_2,
    // output_commitment_1, output_commitment_2, public_amount, token_mint]` -
    // with no root in it, so like `unshield` it never attests that the notes
    // being spent were ever deposited.
    //
    // It moves no lamports, which is why it was left registered when `unshield`
    // was disabled. That is not enough. An attacker spends two INVENTED notes
    // and this instruction inserts two unbacked commitments as real leaves, and
    // Merkle leaves are PERMANENT. A correctly fixed `unshield` - route (a) in
    // the block below - would then honour them, because by then their
    // membership would be genuine. The exploit is planted now and paid out
    // later, which is the worst shape a defect can have: the audit that
    // re-enables withdrawals would find a clean instruction and a poisoned tree.
    //
    // MEASURED BEFORE DISABLING, and this is why it costs nothing today: NO
    // CLIENT IN THIS REPO CAN CALL IT. Every base-pool call site builds the
    // discriminators `global:shield_stark`, `global:transfer_stark` and
    // `global:unshield_stark` (apps/extension/src/shared/services/zk.ts:1539
    // among others), while Anchor derives this program's from the FUNCTION
    // names - `global:shield`, `global:transfer`, `global:unshield`. No IDL this
    // repo has ever built carries a `_stark`-suffixed base-pool instruction, so
    // the whole base-pool STARK path has been unreachable from every shipped
    // client for as long as those names have disagreed. Production is the
    // denominated v3 instructions, which are untouched.
    //
    // CONSEQUENCE, STATED PLAINLY: with both disabled, notes in the base
    // `ShieldedPool` can no longer be moved or withdrawn by this program. On
    // devnet that is 3.42 SOL of no monetary value, and there is no mainnet
    // deployment. Re-enabling is uncommenting, and must happen with route (a).
    /*
    /// Transfer shielded tokens privately using STARK circuit 5 (transfer) —
    /// quantum-resistant. Spends two input notes and creates two output
    /// commitments. public_amount = 0 (no net value change).
    /// Requires a pre-verified STARK proof buffer from p01_stark_verifier.
    ///
    /// UNRESOLVED, SAME DEFECT AS THE DISABLED `unshield` BELOW: this is the
    /// other C5 consumer, and it proves membership of the spent notes exactly as
    /// little — `transfer_stark.rs` rebuilds the same six-value public-inputs
    /// hash with no root in it. It is left registered because it moves no
    /// lamports and `unshield` was the base pool's only exit, so on its own it
    /// cannot pay anyone. It is NOT harmless: an attacker can spend two invented
    /// notes and have this instruction insert two unbacked commitments as real
    /// leaves, and Merkle leaves are permanent. A correctly-fixed `unshield`
    /// would then honour those leaves, because their membership would be
    /// genuine. Disabling this too costs nothing today and should be decided
    /// alongside re-enabling `unshield`.
    pub fn transfer(
        ctx: Context<TransferStark>,
        nullifier_1: [u8; 32],
        nullifier_2: [u8; 32],
        output_commitment_1: [u8; 32],
        output_commitment_2: [u8; 32],
        merkle_root: [u8; 32],
        new_root: [u8; 32],
    ) -> Result<()> {
        instructions::transfer_stark::handler(
            ctx,
            nullifier_1,
            nullifier_2,
            output_commitment_1,
            output_commitment_2,
            merkle_root,
            new_root,
        )
    }
    */
    // === end DISABLED block (transfer registration) ===


    // === DISABLED (circuit-5 only, NO membership proof of any kind =
    //     unshield-undeposited risk, FUND LOSS). Same defect class the v2
    //     denominated instructions were retired for, one circuit worse. ===
    //
    // `unshield` was the ONLY instruction that moves value out of the base
    // `ShieldedPool` (`shield` only pays in; `transfer` moves no lamports), and
    // it proved nothing about where the spent notes came from:
    //
    //   * the handler took `_merkle_root` and never read it — the leading
    //     underscore was the whole tell;
    //   * the C5 public-inputs hash it reconstructs binds exactly six values —
    //     `[nullifier_1, nullifier_2, output_commitment_1, output_commitment_2,
    //     public_amount, token_mint]` — and no root;
    //   * so the proof attests knowledge of two nullifiers, two output
    //     commitments, an amount and a mint, and NEVER that the notes being
    //     spent were ever deposited.
    //
    // The nullifier PDAs are not a defense: they stop reuse of a nullifier, and
    // the attacker picks their own nullifiers. Four invented witnesses through
    // the HONEST prover produce a proof this instruction accepts, draining up to
    // `pool.total_shielded` per pass.
    //
    // WHY THIS IS DISABLED RATHER THAN GATED ON A C3 PROOF. Every instruction
    // that was fixed for this defect — `unshield_denominated_stark_v3`,
    // `subscribe_private_stark`, `split_note_stark` — pairs C1 with C3 and ties
    // them through ONE shared value: C1 publishes the note commitment, so the
    // `stark_commitment` argument can be fed into both public-input hashes and
    // a lie about either fails one of them. C5 has no such value. Its public
    // inputs are the six above; `in_commitment_1` / `in_commitment_2` are
    // computed inside the trace (cycles 3 and 6 of `stark/src/air/transfer.rs`)
    // and are neither published nor boundary-asserted. There is therefore
    // nothing on chain to tie a C3 leaf to a C5 input note: bolting two C3
    // buffers onto this instruction would let an attacker prove membership for
    // any two publicly-known deposited leaves while spending four invented
    // notes, and both checks would pass. That is a half-binding that reads as
    // safe and drains exactly as fast, so it is not being shipped.
    //
    // THE REAL FIX, both routes, both blocked here. Either (a) C5 publishes
    // `in_commitment_1` / `in_commitment_2` as public inputs so a C3 proof per
    // input note can be tied to them — a circuit + deployed-verifier change,
    // under hard freeze until 2026-09-04; or (b) the caller reveals the note
    // `owner` so the program can recompute `nullifier_i == Poseidon(in_commit_i,
    // owner)` on chain and pivot C3 off `in_commit_i` — sound, but `owner` is
    // the stable per-user value behind every note this wallet holds, so
    // publishing it makes all of a user's withdrawals linkable and destroys the
    // property the pool exists to provide. Route (a) is the one to take.
    //
    // The module stays compiled (see instructions/mod.rs) so the handler is
    // still type-checked against the state structs and route (a) does not also
    // have to repair bit-rot. Unregistered is as unreachable as uncompiled:
    // `sha256("global:unshield")[..8]` no longer resolves to anything and the
    // instruction is gone from the IDL.
    /*
    /// Unshield tokens from the base pool using STARK circuit 5 (transfer) —
    /// quantum-resistant. public_amount = -amount (two's complement u64)
    /// ensures value conservation between the two output notes and the
    /// withdrawn `amount`.
    /// Requires a pre-verified STARK proof buffer from p01_stark_verifier.
    pub fn unshield(
        ctx: Context<UnshieldStark>,
        nullifier_1: [u8; 32],
        nullifier_2: [u8; 32],
        output_commitment_1: [u8; 32],
        output_commitment_2: [u8; 32],
        merkle_root: [u8; 32],
        amount: u64,
        new_root: [u8; 32],
    ) -> Result<()> {
        instructions::unshield_stark::handler(
            ctx,
            nullifier_1,
            nullifier_2,
            output_commitment_1,
            output_commitment_2,
            merkle_root,
            amount,
            new_root,
        )
    }
    */
    // === end DISABLED block (unshield registration) ===

    // REMOVED (P9 STARK migration):
    //   update_verification_key, init_vk_data, write_vk_data — the base pool
    //   no longer carries a Groth16 VK. STARK circuits are pinned in
    //   p01_stark_verifier; no per-pool VK upload is needed.
    //   transfer_via_relayer — relaying is handled by p01_relayer.

    // -----------------------------------------------------------------------
    // Denominated Pool instructions (Tornado Cash model — fixed denominations)
    // -----------------------------------------------------------------------

    /// Initialize a denominated shielded pool for a specific token + denomination
    /// Each pool enforces a fixed deposit/withdrawal amount for maximum anonymity
    #[cfg(not(feature = "mainnet"))] pub fn init_denominated_pool(
        ctx: Context<InitDenominatedPool>,
        vk_hash: [u8; 32],
        token_mint: Pubkey,
        denomination: u64,
        epoch_delay: u64,
    ) -> Result<()> {
        instructions::init_denominated_pool::handler(ctx, vk_hash, token_mint, denomination, epoch_delay)
    }

    /// Shield tokens into a denominated pool (deposit exactly denomination amount)
    /// Commitment = Poseidon(nullifier_preimage, secret, deposit_epoch, token_mint)
    /// No amount in the commitment — denomination enforced at program level
    // === DISABLED: a pool with no exit must not take deposits. ===
    //
    // 🚨 THIS ONE WAS ALREADY A TRAP BEFORE TONIGHT, AND IT IS REACHABLE.
    //
    // `unshield_denominated_stark` and `transfer_denominated_stark` — the v2
    // withdrawal and transfer — are unregistered below, retired for the same
    // no-membership-proof defect. `shield_denominated` was left registered, so
    // the v2 denominated pool has accepted deposits it can never pay out.
    //
    // And unlike the base pool, a shipped client can still reach it:
    // `apps/mobile/services/denominatedPool/index.ts:1331` builds
    // `global:shield_denominated` and lands, while its withdrawal at `:1734`
    // builds `global:unshield_denominated_stark` and gets
    // InstructionFallbackNotFound. Deposit works, withdrawal does not, and the
    // difference only shows up after the money is in.
    //
    // ⛔ Re-enabling the v2 WITHDRAWAL is not the fix — it carries the drain
    // this program retired it for. Production is v3 (`shield_denominated_v3`,
    // `unshield_denominated_stark_v3`), which requires a C3 membership proof and
    // is untouched. Anything already sitting in a v2 pool needs a deliberate,
    // audited migration, not an instruction switched back on.
    /*
    pub fn shield_denominated(
        ctx: Context<ShieldDenominated>,
        commitment: [u8; 32],
        new_root: [u8; 32],
    ) -> Result<()> {
        instructions::shield_denominated::handler(ctx, commitment, new_root)
    }
    */
    // === end DISABLED block (shield_denominated v2 registration) ===


    // === Deprecated v2 (circuit-1 only, no C3 membership proof = unshield-undeposited risk). Production is v3-only. ===
    // unshield_denominated_stark — superseded by unshield_denominated_stark_v3.
    /*
    /// Unshield from denominated pool using STARK proof (quantum-resistant).
    /// Requires a pre-verified STARK proof buffer from p01_stark_verifier.
    /// The STARK proof replaces Groth16 — no elliptic curve pairings needed.
    ///
    /// `min_epoch == 0` bypasses the maturity check (emergency-like behavior).
    /// Event shape is identical for both paths so on-chain observers cannot
    /// distinguish emergency withdrawals from mature ones.
    pub fn unshield_denominated_stark(
        ctx: Context<UnshieldDenominatedStark>,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        min_epoch: u64,
        stark_commitment: u64,
    ) -> Result<()> {
        instructions::unshield_denominated_stark::handler(ctx, nullifier, merkle_root, min_epoch, stark_commitment)
    }
    */
    // === end Deprecated v2 block (unshield_denominated_stark registration) ===

    /// Resize an existing denominated pool to accommodate new fields
    #[cfg(not(feature = "mainnet"))] pub fn resize_denominated_pool(ctx: Context<ResizeDenominatedPool>) -> Result<()> {
        instructions::resize_denominated_pool::handler(ctx)
    }

    // -----------------------------------------------------------------------
    // [ERAS / DEPTH-19 / RING-255 2026-09-06] A pool that never fills.
    // -----------------------------------------------------------------------

    /// Deepen a live V3 tree in place (15 -> up to 19), lifting the current
    /// root and the newest `keep_roots` historical roots through the new empty
    /// levels (~138,000 CU per root at four levels; the rest are dropped).
    /// Authority-only. Clients send `new_depth - 11` siblings afterwards.
    #[cfg(not(feature = "mainnet"))] pub fn migrate_tree_depth(
        ctx: Context<MigrateTreeDepth>,
        new_depth: u8,
        keep_roots: u8,
    ) -> Result<()> {
        instructions::migrate_tree_depth::handler(ctx, new_depth, keep_roots)
    }

    /// Grow a legacy pool account to the current `LEN` and raise its root ring
    /// from 100 to `MAX_HISTORICAL_ROOTS`. Idempotent. Authority-only.
    #[cfg(not(feature = "mainnet"))] pub fn migrate_pool_capacity(ctx: Context<MigratePoolCapacity>) -> Result<()> {
        instructions::migrate_pool_capacity::handler(ctx)
    }

    /// Create the `PoolDirectory` of an existing era-0 pool. `margin_leaves`
    /// of 0 selects the default. Authority-only, once per denomination.
    #[cfg(not(feature = "mainnet"))] pub fn init_pool_directory(ctx: Context<InitPoolDirectory>, margin_leaves: u64) -> Result<()> {
        instructions::init_pool_directory::handler(ctx, margin_leaves)
    }

    /// Create era `n >= 1` of a denomination by hand (directory authority).
    /// PDA seeds: [b"denominated_pool_v4", token_mint, denomination_le, era_le].
    #[cfg(not(feature = "mainnet"))] pub fn init_pool_era(
        ctx: Context<InitPoolEra>,
        vk_hash: [u8; 32],
        token_mint: Pubkey,
        denomination: u64,
        epoch_delay: u64,
        era: u16,
    ) -> Result<()> {
        instructions::init_pool_era::handler(ctx, vk_hash, token_mint, denomination, epoch_delay, era)
    }

    /// Open era n+1 once era n is within `margin_leaves` of full. Anyone may
    /// call it; the caller pays the rent. Re-points the directory.
    #[cfg(not(feature = "mainnet"))] pub fn open_next_era(ctx: Context<OpenNextEra>) -> Result<()> {
        instructions::open_next_era::handler(ctx)
    }

    // -----------------------------------------------------------------------
    // V3 Denominated Pool instructions (Goldilocks Poseidon, end-to-end PQ).
    // v2 instructions stay live for the 30-day deprecation window.
    // -----------------------------------------------------------------------

    /// Initialize a V3 denominated shielded pool (Goldilocks Poseidon tree).
    /// PDA seed: [b"denominated_pool_v3", token_mint, denomination_le_bytes].
    #[cfg(not(feature = "mainnet"))] pub fn init_denominated_pool_v3(
        ctx: Context<InitDenominatedPoolV3>,
        vk_hash: [u8; 32],
        token_mint: Pubkey,
        denomination: u64,
        epoch_delay: u64,
    ) -> Result<()> {
        instructions::init_denominated_pool_v3::handler(
            ctx, vk_hash, token_mint, denomination, epoch_delay,
        )
    }

    /// Shield into a V3 pool. Requires a pre-verified C6 (merkle_update) STARK
    /// proof buffer attesting the depth-12 SUBTREE transition
    /// `old_subtree_root -> new_subtree_root` for this leaf.
    ///
    /// ⛔ `new_root` IS NO LONGER AN ARGUMENT, and reintroducing it is the one
    /// change that would undo this instruction's security. Since 2026-08-29 C6
    /// proves an insertion into a 12-level subtree, not the whole tree, so the
    /// pool root is COMPUTED here by folding the top levels against the pool
    /// account's own `filled_subtrees` -- see `state::insert_root`. A
    /// caller-supplied pool root is precisely what that fold exists to refuse.
    #[cfg(not(feature = "mainnet"))] pub fn shield_denominated_v3(
        ctx: Context<ShieldDenominatedV3>,
        commitment: [u8; 32],
        old_subtree_root: [u8; 32],
        new_subtree_root: [u8; 32],
        new_subtrees: Vec<[u8; 32]>,
    ) -> Result<()> {
        instructions::shield_denominated_v3::handler(
            ctx, commitment, old_subtree_root, new_subtree_root, new_subtrees,
        )
    }

    /// Unshield from a V3 pool using two STARK proof buffers:
    ///   - C1 (pool_commitment): proves nullifier + commitment.
    ///   - C3 (merkle_path): proves the commitment is at the supplied
    ///     merkle root (closes the v2 trust gap where membership was
    ///     never proven on-chain).
    /// ⛔ `subtree_root`, `siblings` and `directions` ARE NOT OPTIONAL, and they
    /// are not a convenience. Since 2026-08-29 the C3 proof attests membership
    /// in a depth-12 SUBTREE, so the handler must walk the remaining levels to
    /// reach a pool root. Without them a C3 proof means "this leaf is in SOME
    /// tree", which anyone satisfies with a tree they built themselves.
    ///
    /// None of the three is trusted: the walk's result must equal the named
    /// `merkle_root`, and that root must already be in the pool's ring.
    #[cfg(not(feature = "mainnet"))] pub fn unshield_denominated_stark_v3(
        ctx: Context<UnshieldDenominatedStarkV3>,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        min_epoch: u64,
        stark_commitment: u64,
        recipient: [u8; 32],
        subtree_root: u64,
        siblings: Vec<u64>,
        directions: Vec<u8>,
    ) -> Result<()> {
        instructions::unshield_denominated_stark_v3::handler(
            ctx, nullifier, merkle_root, min_epoch, stark_commitment, recipient,
            subtree_root, siblings, directions,
        )
    }

    /// [C7] Unshield from a V3 pool on ONE circuit-7 proof.
    ///
    /// v3 above stays registered and is still the only path that works against
    /// the verifier deployed on devnet today. This one requires the C7-aware
    /// verifier; until that binary is live, a proof built for it is rejected at
    /// the END of a ~150-transaction upload.
    ///
    /// What it buys over v3:
    ///   * The note commitment is never published. v3 has to publish it to tie
    ///     C1 and C3 together, which points at the deposit that funded the
    ///     spend — the linkage the circuit exists to remove.
    ///   * The recipient is bound by the proof transcript
    ///     (`sha256(recipient_pubkey)` is four of the six public inputs), not
    ///     just by the payer signature.
    ///   * One `ProofBuffer` rent instead of two, on a 77,965-byte wire
    ///     instead of 147,038 — a 1.9x cut, not the 3.3x this comment used to
    ///     claim. 147,038 is MEASURED, not derived: a live scan of a real
    ///     C1+C3 upload read 148 chunks / 147,038 bytes (verify/p01-verify.mjs,
    ///     probe P3/P3b). 258,958 is the pre-B4 pair-leaf figure.
    ///
    /// ⛔ `subtree_root` is a DEPTH-12 root, not the pool root. The handler
    /// walks the remaining `tree_depth - 12` levels against `siblings` /
    /// `directions` and requires the result to equal `merkle_root`, which must
    /// itself be a root the pool published. Skipping that walk makes this a
    /// fund-loss instruction: anyone can build their own twelve levels over an
    /// invented leaf.
    #[cfg(not(feature = "mainnet"))] pub fn unshield_denominated_stark_v4(
        ctx: Context<UnshieldDenominatedStarkV4>,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        subtree_root: u64,
        siblings: Vec<u64>,
        directions: Vec<u8>,
        recipient: [u8; 32],
    ) -> Result<()> {
        instructions::unshield_denominated_stark_v4::handler(
            ctx, nullifier, merkle_root, subtree_root, siblings, directions, recipient, false,
        )
    }

    /// The same spend, submitted by somebody else, paid for out of the note.
    ///
    /// Same accounts, same arguments, same handler — only the last literal
    /// differs. It is a SIBLING instruction and not a flag on the existing one
    /// because a flag is a field a caller controls, and because the demo path
    /// must stay byte-identical: `unshield_denominated_stark_v4` still calls
    /// the handler with `false` and cannot be talked into paying anybody.
    ///
    /// # What this buys, and what it does not
    ///
    /// It is BUILT to close P11 — the last `[open]` probe in
    /// verify/p01-verify.mjs — by making the fee payer somebody with no funding
    /// edge to the buyer. ⚠️ As of writing that is intent, not measurement: no
    /// relayed spend has landed on chain and P11 has not been re-run against
    /// one. Do not repeat "P11 is closed" anywhere until this instruction has
    /// executed on devnet and the probe says PASS on that signature. It is
    /// only safe to hand a proof to a stranger because circuit 7 binds the
    /// recipient: substituting it changes `public_inputs_hash` and the spend is
    /// refused. v3 had no such binding, which is why its relayer could only
    /// ever be trusted infrastructure.
    ///
    /// ⚠️ P6 stays FAIL and always will: every Solana transaction has a fee
    /// payer with a funding history. What changes is WHO it is, never that one
    /// exists. The deposit side (P8/P9) is untouched by this instruction.
    ///
    /// 🚨 A relayer only hides a crowd. One user routing through one relayer
    /// partitions the anonymity set back to one, and the relayer operator key
    /// must not itself be a public name — the retired nodes signed with
    /// `TREASURY_AUTHORITY`, which made the whole exercise self-defeating.
    #[cfg(not(feature = "mainnet"))] pub fn unshield_denominated_stark_v4_relayed(
        ctx: Context<UnshieldDenominatedStarkV4>,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        subtree_root: u64,
        siblings: Vec<u64>,
        directions: Vec<u8>,
        recipient: [u8; 32],
    ) -> Result<()> {
        instructions::unshield_denominated_stark_v4::handler(
            ctx, nullifier, merkle_root, subtree_root, siblings, directions, recipient, true,
        )
    }

    // -----------------------------------------------------------------------
    // Subscription Vault instructions
    //
    // A subscription is a ONE-WAY PREPAID ENVELOPE. Money that enters a vault
    // can only ever leave it toward the retailer. The subscriber's controls are
    // pause (freeze the clock, lose access) and resume. There is no
    // cancellation and no refund — `cancel_normal` and `cancel_private_stark`
    // have been removed; see instructions/mod.rs for why. The subscriber must
    // be told this BEFORE they pay.
    //
    // A vault can only be OPENED privately. `subscribe_normal` used to sit here
    // and seeded its vault PDA on the subscriber's wallet pubkey, which let
    // anyone re-derive the address for a (wallet, merchant) pair and read
    // subscription membership straight off the chain. It has been removed too.
    // The `*_normal` lifecycle instructions remain so the normal-mode vaults
    // already on chain can still be paused, resumed and claimed.
    //
    // `claim_period` is the only instruction that can close a vault, in either
    // mode, and it does so on the claim that spends the last funded period.
    // -----------------------------------------------------------------------

    /// Create a private subscription vault using STARK proof (quantum-resistant).
    ///
    /// REMOVED ARGUMENT: `client_stealth_meta: Option<[u8; 64]>` used to sit
    /// between `stark_commitment` and `license_commitment` as argument #9. It
    /// carried a 64-byte subscriber-controlled stealth address
    /// (`[spending_pub(32) | viewing_pub(32)]`) that routed the refund through
    /// `p01_relayer` on cancel. There is no cancel and no refund, so it could
    /// no longer do anything except publish a stealth address on a public
    /// chain. Keeping it as an ignored parameter would have left those bytes in
    /// the transaction payload, which is as public as the account they used to
    /// land in — so the argument is gone, not merely unread. THIS MOVES THE
    /// ARGUMENT ENCODING: every caller must drop the `Option` tag byte at that
    /// offset. All in-tree callers were updated in the same commit.
    ///
    /// The `SubscriptionVault::client_stealth_meta` FIELD is untouched and
    /// still occupies its 65 bytes, always `None`, so `SubscriptionVault::LEN`
    /// and every account decoder keep working against the vaults already live
    /// on devnet.
    ///
    /// ARGUMENTS NOT ADDED — `vault_bump: u8` and `nullifier_record_bump: u8`.
    /// Ten subscriptions at identical denomination and vault size consumed
    /// 28,918 to 40,721 CU, all ten distinct, because `vault` and
    /// `nullifier_record` are the two PDAs derived at runtime with a bare
    /// `bump`. Taking both bumps as arguments and writing `bump = <arg>` looks
    /// like a five-line fix for that and is not one: on an `init` account
    /// anchor-syn 0.32.1 runs `find_program_address` either way and a bump
    /// target only adds an equality check on top, so the change buys zero
    /// compute units while forcing a coordinated encoder update in apps/web,
    /// apps/extension and apps/mobile — every one of which hand-rolls this
    /// payload. Going further and dropping `init` to reach the constant-cost
    /// `create_program_address` form would hand the caller ~128 valid record
    /// addresses for one nullifier, i.e. a pool drain. Measurements, citations
    /// and the answer to "does a public bump reveal anything new" are in the
    /// block at the END of `instructions/subscribe_private_stark.rs` (it sits
    /// there, not next to the fields it describes, so that it shifts none of
    /// the 38 numbered citations that point into that file), pinned by
    /// `pda_bump_guard` in the same place.
    #[cfg(not(feature = "mainnet"))] pub fn subscribe_private_stark(
        ctx: Context<SubscribePrivateStark>,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        min_epoch: u64,
        subscriber_commitment: [u8; 32],
        rate: u64,
        interval_slots: u64,
        vk_hash_subscriber: [u8; 32],
        stark_commitment: u64,
        license_commitment: Option<[u8; 32]>,
        subtree_root: u64,
        siblings: Vec<u64>,
        directions: Vec<u8>,
    ) -> Result<()> {
        instructions::subscribe_private_stark::handler(
            ctx, nullifier, merkle_root, min_epoch, subscriber_commitment, rate,
            interval_slots, vk_hash_subscriber, stark_commitment, license_commitment,
            subtree_root, siblings, directions,
        )
    }

    /// [C7] Open a private subscription vault on ONE circuit-7 proof.
    ///
    /// v3 above stays registered and UNTOUCHED. It is the only path a note whose
    /// blinding is unknown can be spent on, and apps/mobile still spends on the
    /// C1+C3 pair; removing it strands those notes.
    ///
    /// What it buys over v3:
    ///   * The note commitment is never published. v3 has to publish it to tie
    ///     C1 and C3 together, which points at the deposit that funded the
    ///     subscription — the linkage the circuit exists to remove.
    ///   * `min_epoch` is gone, removed rather than ignored: every shipped
    ///     surface already sends 0, because since commitment blinding shipped
    ///     the `deposit_epoch` slot carries a 63-bit PRF secret and passing the
    ///     real value would publish the blinding in the clear AND make the note
    ///     permanently un-subscribable. An ignored parameter still puts its
    ///     bytes on the wire.
    ///   * One `ProofBuffer` rent instead of two.
    ///
    /// 🚨 THE PROOF BINDS A DOMAIN-TAGGED COMPOSITE, NOT A PUBKEY. Four of the
    /// six public inputs are
    /// `sha256("P01:C7:SUBSCRIBE:v1" || vault || rate || interval_slots ||
    /// vk_hash_subscriber || license)`. Binding the vault alone is NOT enough
    /// here, and that is the one place this instruction departs from
    /// `unshield_denominated_stark_v4`: in an unshield the destination is the
    /// whole economic statement, but in a subscribe `rate` and `interval_slots`
    /// decide how fast the retailer empties the vault. `claim_period` is
    /// permissionless and there is no cancel and no refund, so a relayer holding
    /// the buffer who could choose the terms would set `rate = denomination`,
    /// `interval_slots = 1` and hand the retailer the subscriber's whole prepaid
    /// envelope one slot after subscribe. The domain tag is the other half: it
    /// is what stops a buffer minted for an unshield being spent here.
    ///
    /// ⛔ `subtree_root` is a DEPTH-12 root, not the pool root. The handler walks
    /// the remaining `tree_depth - 12` levels against `siblings` / `directions`
    /// and requires the result to equal `merkle_root`, which must itself be a
    /// root the pool published. Skipping that walk makes this a fund-loss
    /// instruction: anyone can build their own twelve levels over an invented
    /// leaf. v3 subscribe needs no walk because C3 proves the full-depth path.
    ///
    /// ⛔ NO PROTOCOL FEE, deliberately. `vault.total_deposited` is what
    /// `funded_periods()` divides; netting a fee out of it makes the final
    /// `claim_period` revert on its rent-floor require, and `claim_period` is the
    /// only instruction that can close a vault. Charging one is a MONEY DECISION
    /// and it arrives together with `total_deposited = recipient_amount`.
    ///
    /// ARGUMENTS NOT ADDED — `vault_bump: u8` and `nullifier_record_bump: u8`.
    /// Same measurement as v3: on an `init` account anchor-syn 0.32.1 runs
    /// `find_program_address` either way, so a bump target buys zero compute
    /// units, and dropping `init` to reach the constant-cost form would hand the
    /// caller ~128 valid record addresses for one nullifier. Pinned by
    /// `pda_bump_guard` in the instruction file.
    #[cfg(not(feature = "mainnet"))] pub fn subscribe_private_stark_v4(
        ctx: Context<SubscribePrivateStarkV4>,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        subtree_root: u64,
        siblings: Vec<u64>,
        directions: Vec<u8>,
        subscriber_commitment: [u8; 32],
        rate: u64,
        interval_slots: u64,
        vk_hash_subscriber: [u8; 32],
        license_commitment: Option<[u8; 32]>,
    ) -> Result<()> {
        instructions::subscribe_private_stark_v4::handler(
            ctx,
            nullifier,
            merkle_root,
            subtree_root,
            siblings,
            directions,
            subscriber_commitment,
            rate,
            interval_slots,
            vk_hash_subscriber,
            license_commitment,
        )
    }

    /// Pause a private subscription vault using STARK proof (quantum-resistant)
    #[cfg(not(feature = "mainnet"))] pub fn pause_private_stark(ctx: Context<PausePrivateStark>) -> Result<()> {
        instructions::pause_private_stark::handler(ctx)
    }

    /// Resume a private subscription vault using STARK proof (quantum-resistant)
    #[cfg(not(feature = "mainnet"))] pub fn resume_private_stark(ctx: Context<ResumePrivateStark>) -> Result<()> {
        instructions::resume_private_stark::handler(ctx)
    }

    // === REMOVED: cancel_private_stark. It carried a circuit-0 STARK ownership
    // proof, the stealth-meta CPI into `p01_relayer::submit_refund_job` and a
    // re-shield back into the source denominated pool — all of it in service of
    // a refund that no longer exists. Nothing else in this program used that
    // machinery: every `*_stark` instruction carries its own private copy of
    // the ProofBuffer constants and parser, so no shared helper went with it.
    // See instructions/mod.rs for the decision. ===

    // === Deprecated v2 (circuit-1 only, no C3 membership proof = unshield-undeposited risk). Production is v3-only. ===
    // transfer_denominated_stark — superseded by transfer_denominated_stark_v3.
    /*
    /// Transfer a note within a denominated pool using STARK proof (quantum-resistant).
    /// The old note is nullified and a new commitment is inserted into the tree.
    /// No funds move — same pool, same denomination.
    pub fn transfer_denominated_stark(
        ctx: Context<TransferDenominatedStark>,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        min_epoch: u64,
        stark_commitment: u64,
        new_commitment: [u8; 32],
        new_root: [u8; 32],
    ) -> Result<()> {
        instructions::transfer_denominated_stark::handler(
            ctx,
            nullifier,
            merkle_root,
            min_epoch,
            stark_commitment,
            new_commitment,
            new_root,
        )
    }
    */
    // === end Deprecated v2 block (transfer_denominated_stark registration) ===

    /// Phase E v1 — drain a per-pool fee_escrow PDA into an arbitrary
    /// destination. Only `fee::TREASURY_AUTHORITY` can sign. Records each
    /// sweep in a SweepRecord PDA (per-slot idempotent).
    #[cfg(not(feature = "mainnet"))] pub fn sweep_fee_escrow(
        ctx: Context<SweepFeeEscrow>,
        amount: u64,
        slot: u64,
    ) -> Result<()> {
        instructions::sweep_fee_escrow::handler(ctx, amount, slot)
    }

    /// V3 transfer of a note within a denominated pool using THREE STARK proofs:
    ///   - C1 (pool_commitment): proves ownership of the old note.
    ///   - C3 (merkle_path): proves the old commitment is at `merkle_root`
    ///     (closes the v2 trust gap where membership was never on-chain proven).
    ///   - C6 (merkle_update): proves the new commitment insertion against the
    ///     current pool root.
    /// Funds do not move (same pool, same denomination). Universal `LeafInserted`
    /// is emitted by `insert_with_root_v3`.
    #[cfg(not(feature = "mainnet"))] pub fn transfer_denominated_stark_v3(
        ctx: Context<TransferDenominatedStarkV3>,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        min_epoch: u64,
        stark_commitment: u64,
        new_commitment: [u8; 32],
        c6_old_subtree_root: u64,
        c6_new_subtree_root: u64,
        new_subtrees: Vec<[u8; 32]>,
        subtree_root: u64,
        siblings: Vec<u64>,
        directions: Vec<u8>,
    ) -> Result<()> {
        instructions::transfer_denominated_stark_v3::handler(
            ctx,
            nullifier,
            merkle_root,
            min_epoch,
            stark_commitment,
            new_commitment,
            c6_old_subtree_root,
            c6_new_subtree_root,
            new_subtrees,
            subtree_root,
            siblings,
            directions,
        )
    }

    /// Split a note into multiple notes in a lower-denomination pool using STARK
    /// (quantum-resistant). Uses circuit 1 for source ownership; output commitments
    /// are bound by the payer's signature on the instruction data.
    #[cfg(not(feature = "mainnet"))] pub fn split_note_stark(
        ctx: Context<SplitNoteStark>,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        min_epoch: u64,
        stark_commitment: u64,
        num_outputs: u8,
        output_commitments: Vec<[u8; 32]>,
        new_roots: Vec<[u8; 32]>,
        subtree_root: u64,
        siblings: Vec<u64>,
        directions: Vec<u8>,
    ) -> Result<()> {
        instructions::split_note_stark::handler(
            ctx,
            nullifier,
            merkle_root,
            min_epoch,
            stark_commitment,
            num_outputs,
            output_commitments,
            new_roots,
            subtree_root,
            siblings,
            directions,
        )
    }

    /// Propose a two-step authority transfer (current authority only)
    #[cfg(not(feature = "mainnet"))] pub fn propose_authority_transfer(
        ctx: Context<ProposeAuthorityTransfer>,
        new_authority: Pubkey,
    ) -> Result<()> {
        instructions::propose_authority_transfer::handler(ctx, new_authority)
    }

    /// Accept a pending authority transfer (proposed authority only)
    #[cfg(not(feature = "mainnet"))] pub fn accept_authority_transfer(ctx: Context<AcceptAuthorityTransfer>) -> Result<()> {
        instructions::accept_authority_transfer::handler(ctx)
    }

    // -----------------------------------------------------------------------
    // Sealed-Bid Auction Escrow instructions
    // -----------------------------------------------------------------------

    // === PoW & research — Groth16/SNARK path, removed from production (STARK-only flow). Re-enable requires a real ceremony + VK pinning. ===
    // Sealed-bid auction escrow trio (escrow_shield is Groth16-backed; the
    // release/outcome cranks belong to the same Arcium auction flow). Not part
    // of the v3 production path. update_escrow_vk / *_escrow_vk_data below stay.
    /*
    /// Lock a denominated pool note into escrow for a sealed-bid auction.
    /// Consumes the old note (nullifier) and stores two conditional commitments:
    /// pay_commitment (seller wins) and refund_commitment (bidder loses).
    pub fn escrow_shield(
        ctx: Context<EscrowShield>,
        proof: Groth16Proof,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        min_epoch: u64,
        auction_id: [u8; 32],
        pay_commitment: [u8; 32],
        refund_commitment: [u8; 32],
    ) -> Result<()> {
        instructions::escrow_shield::handler(ctx, proof, nullifier, merkle_root, min_epoch, auction_id, pay_commitment, refund_commitment)
    }

    /// Release an auction escrow after the Arcium MPC settles the auction.
    /// Inserts the correct commitment (pay or refund) into the Merkle tree.
    /// Permissionless: anyone can crank once outcome is set.
    pub fn escrow_release(
        ctx: Context<EscrowRelease>,
        new_root: [u8; 32],
    ) -> Result<()> {
        instructions::escrow_release::handler(ctx, new_root)
    }

    /// Write the auction outcome to an escrow PDA by reading the finalized
    /// Auction account from p01_arcium. Permissionless cranker.
    pub fn write_escrow_outcome(ctx: Context<WriteEscrowOutcome>) -> Result<()> {
        instructions::write_escrow_outcome::handler(ctx)
    }
    */
    // === end Groth16/SNARK removed block (escrow registrations) ===

    /// Update the escrow bid verification key hash on a denominated pool (admin only).
    #[cfg(not(feature = "mainnet"))] pub fn update_escrow_vk(ctx: Context<UpdateEscrowVk>, new_vk_hash: [u8; 32]) -> Result<()> {
        instructions::update_escrow_vk::handler(ctx, new_vk_hash)
    }

    /// Initialize escrow VK data account (PDA owned by this program).
    #[cfg(not(feature = "mainnet"))] pub fn init_escrow_vk_data(ctx: Context<InitEscrowVkData>, vk_size: u32) -> Result<()> {
        instructions::store_escrow_vk_data::handler_init_escrow_vk(ctx, vk_size)
    }

    /// Write chunk of escrow VK data.
    #[cfg(not(feature = "mainnet"))] pub fn write_escrow_vk_data(ctx: Context<WriteEscrowVkData>, offset: u32, data: Vec<u8>) -> Result<()> {
        instructions::store_escrow_vk_data::handler_write_escrow_vk(ctx, offset, data)
    }

    /// Claim accrued periods from a subscription vault. PERMISSIONLESS: the
    /// funds can only ever reach `vault.retailer`, so nothing is gained by
    /// requiring that key to sign — and requiring it stranded the revenue of
    /// every merchant that lost one. A keeper, the subscriber or a bystander
    /// can push the transaction and pay its fee.
    ///
    /// On the claim that spends the last funded period this also CLOSES the
    /// vault, paying the retailer the sub-period remainder and the rent. It is
    /// the only instruction that can close a SubscriptionVault. Refuses while
    /// the vault is paused UNLESS the vault is already exhausted, which is the
    /// only way a paused vault can ever be closed now that cancellation is
    /// gone.
    #[cfg(not(feature = "mainnet"))] pub fn claim_period(ctx: Context<ClaimPeriod>) -> Result<()> {
        instructions::claim_period::handler(ctx)
    }

    /// Pause a normal subscription vault (subscriber wallet signature).
    /// LEGACY: no new normal-mode vault can be created — `subscribe_normal` was
    /// removed because its PDA leaked (wallet, merchant) membership. This exists
    /// only to service vaults opened before that removal.
    #[cfg(not(feature = "mainnet"))] pub fn pause_normal(ctx: Context<PauseNormal>) -> Result<()> {
        instructions::pause_normal::handler(ctx)
    }

    /// Resume a normal subscription vault (subscriber wallet signature).
    /// LEGACY — services pre-existing normal-mode vaults only.
    #[cfg(not(feature = "mainnet"))] pub fn resume_normal(ctx: Context<ResumeNormal>) -> Result<()> {
        instructions::resume_normal::handler(ctx)
    }

    // === REMOVED: cancel_normal. It refunded the residual to the subscriber
    // and closed the vault. There are no refunds, so it is gone; the exit for a
    // normal-mode vault is now the same as for a private one — the retailer's
    // final `claim_period`, which closes the account and takes the rent. ===

    // -----------------------------------------------------------------------
    // Compliance instructions (ZK-attested range proofs + sanctions innocence)
    // -----------------------------------------------------------------------

    // === PoW & research — Groth16/SNARK path, removed from production (STARK-only flow). Re-enable requires a real ceremony + VK pinning. ===
    // Groth16-backed compliance verifiers. revoke_attestation / check_compliance
    // below do not use Groth16 and stay live.
    /*
    /// Verify a Groth16 range proof and create a ComplianceAttestation.
    /// Proves: min_bound <= secret_balance <= max_bound
    pub fn verify_compliance_range(
        ctx: Context<VerifyComplianceRange>,
        proof: Groth16Proof,
        min_bound: u64,
        max_bound: u64,
        attestation_nonce: [u8; 32],
        expires_in_seconds: i64,
    ) -> Result<()> {
        compliance::verify_compliance_range(ctx, proof, min_bound, max_bound, attestation_nonce, expires_in_seconds)
    }

    /// Verify a Groth16 innocence proof and create a ComplianceAttestation.
    /// Proves: user identity is NOT in the sanctions Merkle tree.
    pub fn verify_compliance_innocence(
        ctx: Context<VerifyComplianceInnocence>,
        proof: Groth16Proof,
        sanctions_root: [u8; 32],
        user_commitment: [u8; 32],
        attestation_nonce: [u8; 32],
        expires_in_seconds: i64,
    ) -> Result<()> {
        compliance::verify_compliance_innocence(ctx, proof, sanctions_root, user_commitment, attestation_nonce, expires_in_seconds)
    }
    */
    // === end Groth16/SNARK removed block (compliance registrations) ===

    /// Revoke a previously issued compliance attestation (authority only).
    #[cfg(not(feature = "mainnet"))] pub fn revoke_attestation(ctx: Context<RevokeAttestation>) -> Result<()> {
        compliance::revoke_attestation(ctx)
    }

    /// Check whether a compliance attestation is currently valid.
    /// Returns Ok(true) if valid, or an error if expired/revoked/unverified.
    #[cfg(not(feature = "mainnet"))] pub fn check_compliance(ctx: Context<CheckCompliance>) -> Result<bool> {
        compliance::check_compliance(ctx)
    }

    // ---- [WP8] the v2 value pool (value_pool/ix.rs; accounts after the signer
    // are remaining accounts in the order of COORD wp8-interface.md) ----

    pub fn vp_init_era<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, era: u64, params: [u64; 32], pause_commitment: [u8; 32], rows: u64, deposit_fee_bps: u64) -> Result<()> {
        value_pool::ix::init_era(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, era, params, pause_commitment, rows, deposit_fee_bps)
    }
    pub fn vp_open_tree<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, era: u64, g: u32) -> Result<()> {
        value_pool::ix::open_tree(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, era, g)
    }
    pub fn vp_deposit<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, door: u64, x: [u64; 4]) -> Result<()> {
        value_pool::ix::deposit(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, door, None, None, x)
    }
    pub fn vp_deposit_envelope<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, face: u64, expected_fee: u64, x: [u64; 4]) -> Result<()> {
        value_pool::ix::deposit(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, face, Some(expected_fee), None, x)
    }
    /// D75: the envelope deposit of a door + 3F era; the signer names the credit (face + 3F), which the pool rechecks.
    pub fn vp_deposit_envelope_prepaid<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, face: u64, expected_fee: u64, expected_credit: u64, x: [u64; 4]) -> Result<()> {
        value_pool::ix::deposit(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, face, Some(expected_fee), Some(expected_credit), x)
    }
    pub fn vp_init_fee_reserve<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, target_lamports: u64) -> Result<()> {
        value_pool::ix::fee_reserve::init(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, target_lamports)
    }
    pub fn vp_refill_relayer<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>) -> Result<()> {
        value_pool::ix::fee_reserve::refill(ctx.remaining_accounts)
    }
    /// D79: the authority sets the refill period (seconds); a reserve installed before D79 is migrated to its layout.
    pub fn vp_set_refill_period<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, period_secs: u64) -> Result<()> {
        value_pool::ix::fee_reserve::set_period(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, period_secs)
    }
    /// D79: the authority sweeps the reserve above its rent plus one target to the treasury of this build.
    pub fn vp_sweep_fee_reserve<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>) -> Result<()> {
        value_pool::ix::fee_reserve::sweep(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts)
    }
    pub fn vp_flush<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>) -> Result<()> {
        value_pool::ix::flush(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts)
    }
    pub fn vp_checkpoint<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>) -> Result<()> {
        value_pool::ix::checkpoint(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts)
    }
    pub fn vp_stage_write<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, offset: u32, data: Vec<u8>) -> Result<()> {
        value_pool::ix::stage_write(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, offset, data)
    }
    pub fn vp_vjs<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>) -> Result<()> {
        value_pool::ix::vjs(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts)
    }
    /// WP10c: reserve the two nullifiers of a VJS flow for its submitter (the flow's first transaction).
    pub fn vp_reserve<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, era: u64, nf1: [u64; 4], nf2: [u64; 4]) -> Result<()> {
        value_pool::ix::reserve::reserve(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, era, nf1, nf2)
    }
    /// WP10c: an expired, unused reservation: bond to the fee pot, rent to its payer (permissionless).
    pub fn vp_expire_reservation<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>) -> Result<()> {
        value_pool::ix::reserve::expire(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts)
    }
    pub fn vp_expire_lease<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>) -> Result<()> {
        value_pool::ix::expire_lease(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts)
    }
    pub fn vp_pause<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, preimage: [u8; 32], brake_head: [u8; 32]) -> Result<()> {
        value_pool::ix::pause(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, preimage, brake_head)
    }
    pub fn vp_brake<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, preimage: [u8; 32], pause_head: [u8; 32]) -> Result<()> {
        value_pool::ix::brake(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, preimage, pause_head)
    }
    #[cfg(not(feature = "mainnet"))] pub fn vp_pause_convert<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, preimage: [u8; 32], brake_head: [u8; 32]) -> Result<()> {
        value_pool::ix::pause_convert(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, preimage, brake_head)
    }
    pub fn vp_config_propose<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, params: [u64; 32], treasury_share: u64, deposit_fee_bps: u64) -> Result<()> {
        value_pool::ix::config_propose(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, params, treasury_share, deposit_fee_bps)
    }
    /// Both the outgoing and incoming authorities approve the same handover.
    pub fn vp_transfer_config_authority<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>) -> Result<()> {
        value_pool::ix::transfer_config_authority(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts)
    }
    pub fn vp_config_apply<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>) -> Result<()> {
        value_pool::ix::config_apply(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts)
    }
    /// [WP8] SD 7.4: a 0.1, 1 or 10 SOL native-SOL v1 note into the value pool through the
    /// v1 unshield's own consume path (an option; v1 stays alive). The first six
    /// arguments are the v1 unshield's, in its order.
    #[allow(clippy::too_many_arguments)]
    #[cfg(not(feature = "mainnet"))] pub fn vp_migrate_v1<'info>(
        ctx: Context<'_, '_, 'info, 'info, UnshieldDenominatedStarkV4<'info>>,
        nullifier: [u8; 32],
        merkle_root: [u8; 32],
        subtree_root: u64,
        siblings: Vec<u64>,
        directions: Vec<u8>,
        recipient: [u8; 32],
        era: u64,
        x: [u64; 4],
    ) -> Result<()> {
        value_pool::ix::migrate::migrate_v1(ctx, nullifier, merkle_root, subtree_root, siblings, directions, recipient, era, x)
    }
    /// [WP8] SD 7.4: sweep a migration PDA (one v1 payout per call).
    #[cfg(not(feature = "mainnet"))] pub fn vp_sweep_migrate<'info>(ctx: Context<'_, '_, 'info, 'info, VpCtx<'info>>, era: u64, x: [u64; 4]) -> Result<()> {
        value_pool::ix::migrate::sweep_migrate(&ctx.accounts.signer.to_account_info(), ctx.remaining_accounts, era, x)
    }
}

/// [WP8] Every value pool instruction: the signer, then remaining accounts.
#[derive(Accounts)]
pub struct VpCtx<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
}

// === PoW & research — Groth16/SNARK path, removed from production (STARK-only flow). Re-enable requires a real ceremony + VK pinning. ===
// Groth16Proof proof type — only referenced by the now-disabled escrow/compliance
// Groth16 instructions and the Groth16Verifier module.
/*
/// Groth16 proof structure for on-chain verification
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct Groth16Proof {
    pub pi_a: [u8; 64],  // G1 point (compressed)
    pub pi_b: [u8; 128], // G2 point (compressed)
    pub pi_c: [u8; 64],  // G1 point (compressed)
}
*/
// === end Groth16/SNARK removed block (Groth16Proof type) ===

// [LEAN 2026-10-10] Feature `mainnet` (Cargo.toml): the mainnet binary carries
// the v2 value pool only. Every `#[cfg(not(feature = "mainnet"))]` above sits
// on the line it gates, never on a line of its own: with overflow-checks on,
// each checked operation stores its panic Location (file, line, column) in the
// binary, so one added line here would change the default build's bytes. Kept
// that way, the default build is byte-identical to the one before the gates
// (sha256 faf954e1..., the devnet program), which is the proof that the gates
// changed nothing there. Out under `mainnet`: v1 (base, denominated v3/v4,
// eras), subscriptions, escrow, compliance, authority transfer, the fee-escrow
// sweep, and vp_migrate_v1 / vp_sweep_migrate (v1 never ran on mainnet). Every
// vp_* instruction kept has the default build's discriminator, accounts and
// handler. tests/mainnet_surface.rs checks both builds' surfaces on the .so.
