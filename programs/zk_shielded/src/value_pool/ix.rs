//! The value pool's instructions (SD 7.1 to 7.5, overrides of the run task:
//! v1 stays alive, five-minute parameters as configuration). Every handler
//! takes the accounts in the order of COORD wp8-interface.md as remaining
//! accounts after the signer.

use super::nft::{self, H32};
use super::*;
use anchor_lang::solana_program::{
    instruction::{get_stack_height, AccountMeta, Instruction},
    log::sol_log_data,
    program::{get_return_data, invoke, invoke_signed},
    system_instruction, system_program,
    sysvar::instructions::{load_current_index_checked, load_instruction_at_checked},
};
use p01_poseidon2::hash::{hash_elements, Digest, Domain};
use solana_sha256_hasher::hashv;
use p01_poseidon2::tree::ZEROS_V2;

type Ai<'info> = AccountInfo<'info>;

#[cfg(not(feature = "mainnet"))] #[path = "migrate.rs"]
pub mod migrate;
#[path = "reserve.rs"]
pub mod reserve;
/// P-2 (audit 2026-12-04): the growing bond of a nullifier reservation, pure arithmetic
#[path = "reserve_bond.rs"]
pub mod reserve_bond;
#[path = "fee_reserve.rs"]
pub mod fee_reserve;

fn pda(seeds: &[&[u8]]) -> (Pubkey, u8) {
    Pubkey::find_program_address(seeds, &crate::ID)
}
fn cfg_key(era: u64) -> Pubkey {
    pda(&[S_CFG, &era.to_le_bytes()]).0
}
fn tree_key(era: u64, g: u64) -> Pubkey {
    pda(&[S_TRE, &era.to_le_bytes(), &(g as u32).to_le_bytes()]).0
}

/// Owner, magic and era of an era-scoped account (SD 7.3 step 0).
fn chk(ai: &Ai, magic: &[u8; 8], era: u64) -> Result<()> {
    require!(ai.owner == &crate::ID, VpError::Account);
    let d = ai.try_borrow_data()?;
    require!(d.len() >= 16 && &d[0..8] == magic && rd(&d, 8) == era, VpError::Account);
    Ok(())
}
fn chk_key(ai: &Ai, key: &Pubkey, magic: &[u8; 8], era: u64) -> Result<()> {
    require!(ai.key == key, VpError::Account);
    chk(ai, magic, era)
}
fn stored_key(d: &[u8], o: usize) -> Pubkey {
    Pubkey::new_from_array(rd32(d, o))
}
/// The config account of `era` (address, owner, magic, era).
fn chk_cfg(ai: &Ai, era: u64) -> Result<()> {
    chk_key(ai, &cfg_key(era), M_CFG, era)
}
fn cfg_era(ai: &Ai) -> Result<u64> {
    require!(ai.owner == &crate::ID, VpError::Account);
    let d = ai.try_borrow_data()?;
    require!(d.len() == CFG_SIZE || (d.len() == CFG_FEE_RESERVE_SIZE && &d[CFG_SIZE..] == M_FEE_RESERVE), VpError::Account);
    require!(&d[0..8] == M_CFG, VpError::Account);
    let era = rd(&d, 8);
    drop(d);
    chk_cfg(ai, era)?;
    Ok(era)
}

fn rent(size: usize) -> Result<u64> {
    Ok(Rent::get()?.minimum_balance(size))
}

/// Create (or adopt a pre-funded) PDA owned by this program.
fn create_pda<'info>(payer: &Ai<'info>, target: &Ai<'info>, system: &Ai<'info>, seeds: &[&[u8]], space: usize) -> Result<()> {
    let (key, bump) = pda(seeds);
    require!(target.key == &key, VpError::Account);
    require!(target.owner == &system_program::ID && target.data_len() == 0, VpError::Account);
    let bump_b = [bump];
    let mut full: Vec<&[u8]> = seeds.to_vec();
    full.push(&bump_b);
    let need = rent(space)?;
    let have = target.lamports();
    if have == 0 {
        invoke_signed(
            &system_instruction::create_account(payer.key, target.key, need, space as u64, &crate::ID),
            &[payer.clone(), target.clone(), system.clone()],
            &[&full],
        )?;
    } else {
        if have < need {
            invoke(&system_instruction::transfer(payer.key, target.key, need - have), &[payer.clone(), target.clone(), system.clone()])?;
        }
        invoke_signed(&system_instruction::allocate(target.key, space as u64), &[target.clone(), system.clone()], &[&full])?;
        invoke_signed(&system_instruction::assign(target.key, &crate::ID), &[target.clone(), system.clone()], &[&full])?;
    }
    Ok(())
}

fn pay<'info>(from: &Ai<'info>, to: &Ai<'info>, system: &Ai<'info>, amount: u64) -> Result<()> {
    if amount > 0 {
        invoke(&system_instruction::transfer(from.key, to.key, amount), &[from.clone(), to.clone(), system.clone()])?;
    }
    Ok(())
}
/// Move lamports out of an account this program owns.
fn move_lamports(from: &Ai, to: &Ai, amount: u64) -> Result<()> {
    if amount > 0 {
        **from.try_borrow_mut_lamports()? = from.lamports().checked_sub(amount).ok_or(error!(VpError::Floor))?;
        **to.try_borrow_mut_lamports()? = to.lamports().checked_add(amount).ok_or(error!(VpError::Floor))?;
    }
    Ok(())
}

fn canonical4(x: &[u64; 4]) -> Result<Digest> {
    Digest::from_limbs(*x).ok_or(error!(VpError::NonCanonical))
}
/// A nullifier's value in the nullifier tree: each limb big-endian, limb 0 first.
pub fn nf_value(l: &[u64]) -> H32 {
    let mut h = [0u8; 32];
    for i in 0..4 {
        h[8 * i..8 * i + 8].copy_from_slice(&l[i].to_be_bytes());
    }
    h
}

fn all_zero(d: &[u8]) -> bool {
    let (pre, mid, post) = unsafe { d.align_to::<u64>() };
    pre.iter().all(|b| *b == 0) && mid.iter().all(|w| *w == 0) && post.iter().all(|b| *b == 0)
}

// ------------------------------------------------------------------ init_era

/// The upgradeable loader (loader v3). A constant of its own: solana_program's module for it is deprecated since 2.3.
pub const LOADER_V3: Pubkey = pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
/// Bytes of a ProgramData account before its ELF: bincode of UpgradeableLoaderState::ProgramData, a u32 tag (3), the
/// slot of the last deployment (u64), then Option<Pubkey> (one tag byte, 1 = Some, and the key; zeros under None).
pub const PROGRAMDATA_META: usize = 45;

/// S1/N1 (2026-11-30): era 0 has no previous era whose authority could sign for it, so only the program's upgrade
/// authority opens it. `programdata` must be this program's ProgramData account (the loader's PDA of the program id,
/// owned by the loader) and must name the signer as its upgrade authority. An immutable program (no upgrade
/// authority) or a program under another loader cannot open era 0.
fn chk_upgrade_authority(signer: &Ai, programdata: &Ai) -> Result<()> {
    let (key, _) = Pubkey::find_program_address(&[crate::ID.as_ref()], &LOADER_V3);
    require!(programdata.key == &key && programdata.owner == &LOADER_V3, VpError::Account);
    let d = programdata.try_borrow_data()?;
    require!(d.len() >= PROGRAMDATA_META && d[0..4] == 3u32.to_le_bytes(), VpError::Account);
    require!(d[12] == 1 && &d[13..PROGRAMDATA_META] == signer.key.as_ref(), VpError::Authority);
    Ok(())
}

/// rem: [config, vault, pot, acc, queue, cptable, system, then era 0: the program's ProgramData account (S1/N1), signer
/// = its upgrade authority; era > 0: the previous era's config, signer = its authority]
/// `pause_commitment` = pause_commit(pause_head, brake_head) of the era's two hash chains (D7, 2026-11-04),
/// computed off-chain; the program cannot check it (only the heads' holders can open it later).
pub fn init_era<'info>(signer: &Ai<'info>, rem: &[Ai<'info>], era: u64, params: [u64; N_PARAMS], pause_commitment: [u8; 32], rows: u64, deposit_fee_bps: u64) -> Result<()> {
    require!(rem.len() >= 7, VpError::Account);
    let (config, vault, pot, acc, queue, cpt, system) = (&rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6]);
    validate_params(&params, None)?;
    validate_deposit_fee(&params, deposit_fee_bps)?;
    require!(rows >= 2 && rows <= 4096, VpError::ConfigInvariant);
    require!(queue.owner == &crate::ID && queue.data_len() == Q_SIZE && all_zero(&queue.try_borrow_data()?), VpError::Account);
    require!(cpt.owner == &crate::ID && cpt.data_len() == ck_size(rows as usize) && all_zero(&cpt.try_borrow_data()?), VpError::Account);
    let eb = era.to_le_bytes();
    if era > 0 {
        let prev = rem.get(7).ok_or(error!(VpError::Account))?;
        chk_cfg(prev, era - 1)?;
        let mut pd = prev.try_borrow_mut_data()?;
        require!(stored_key(&pd, C_AUTH) == *signer.key, VpError::Authority);
        wr(&mut pd, C_CLOSED, 1);
    } else {
        chk_upgrade_authority(signer, rem.get(7).ok_or(error!(VpError::Account))?)?;
    }
    create_pda(signer, config, system, &[S_CFG, &eb], CFG_SIZE)?;
    create_pda(signer, vault, system, &[S_VLT, &eb], VLT_SIZE)?;
    create_pda(signer, pot, system, &[S_POT, &eb], POT_SIZE)?;
    create_pda(signer, acc, system, &[S_ACC, &eb], A_SIZE)?;
    for (ai, m) in [(vault, M_VLT), (pot, M_POT), (acc, M_ACC), (queue, M_QUE), (cpt, M_CKP)] {
        let mut d = ai.try_borrow_mut_data()?;
        d[0..8].copy_from_slice(m);
        wr(&mut d, 8, era);
    }
    {
        let mut q = queue.try_borrow_mut_data()?;
        wr(&mut q, Q_CAPF, Q_CAP);
    }
    {
        let mut c = cpt.try_borrow_mut_data()?;
        wr(&mut c, CK_ROWS, rows);
    }
    let mut d = config.try_borrow_mut_data()?;
    d[0..8].copy_from_slice(M_CFG);
    wr(&mut d, 8, era);
    wr32(&mut d, C_AUTH, &signer.key.to_bytes());
    wr_params(&mut d, C_P, &params);
    wr32(&mut d, C_PAUSE_HEAD, &pause_commitment);
    wr(&mut d, C_DFEE, deposit_fee_bps);
    for (o, k) in [(C_VAULT, vault.key), (C_POT, pot.key), (C_QUEUE, queue.key), (C_CPT, cpt.key), (C_ACC, acc.key)] {
        wr32(&mut d, o, &k.to_bytes());
    }
    Ok(())
}

// ----------------------------------------------------------------- open_tree

/// rem: [config (w), tree PDA (w), nullifier tree (w, pre-created, zero), system]
pub fn open_tree<'info>(signer: &Ai<'info>, rem: &[Ai<'info>], era: u64, g: u32) -> Result<()> {
    require!(rem.len() >= 4, VpError::Account);
    let (config, tree, nft_ai, system) = (&rem[0], &rem[1], &rem[2], &rem[3]);
    chk_cfg(config, era)?;
    let g = g as u64;
    {
        let c = config.try_borrow_data()?;
        require!(g == rd(&c, C_OPEN_TREES) && g <= rd(&c, C_CUR_TREE) + 1, VpError::OpenTree);
    }
    require!(nft_ai.owner == &crate::ID && nft_ai.data_len() == nft::NFT_SIZE, VpError::OpenTree);
    require!(all_zero(&nft_ai.try_borrow_data()?), VpError::OpenTree);
    create_pda(signer, tree, system, &[S_TRE, &era.to_le_bytes(), &(g as u32).to_le_bytes()], T_SIZE)?;
    {
        let mut t = tree.try_borrow_mut_data()?;
        t[0..8].copy_from_slice(M_TRE);
        wr(&mut t, 8, era);
        wr(&mut t, T_G, g);
        wr32(&mut t, T_NFT, &nft_ai.key.to_bytes());
        wr32(&mut t, T_ROOT, &ZEROS_V2[ctree::DEPTH].to_bytes());
    }
    {
        let mut n = nft_ai.try_borrow_mut_data()?;
        n[0..8].copy_from_slice(M_NFT);
        wr(&mut n, 8, era);
        wr(&mut n, nft::N_G, g);
        nft::init(&mut n, &nft::zeros());
    }
    let mut c = config.try_borrow_mut_data()?;
    let o = rd(&c, C_OPEN_TREES);
    wr(&mut c, C_OPEN_TREES, o + 1);
    Ok(())
}

// ------------------------------------------------------- queue and rollover

/// The tree the next leaves go to (SD 7.2 close): if fewer than two positions
/// of the current tree are free (queued leaves counted), close it, make the
/// next tree current (it must be open) and queue there. Returns the target's
/// account (cur or next).
#[inline(never)]
fn place<'a, 'info>(config: &Ai<'info>, queue: &Ai<'info>, cur: &'a Ai<'info>, next: &'a Ai<'info>, era: u64) -> Result<&'a Ai<'info>> {
    let g = rd(&config.try_borrow_data()?, C_CUR_TREE);
    chk_key(cur, &tree_key(era, g), M_TRE, era)?;
    let assigned = rd(&cur.try_borrow_data()?, T_ASSIGNED);
    if assigned + 2 <= TREE_POSITIONS {
        return Ok(cur);
    }
    // close
    require!(next.key == &tree_key(era, g + 1) && next.owner == &crate::ID, VpError::NextTreeNotOpen);
    chk(next, M_TRE, era).map_err(|_| error!(VpError::NextTreeNotOpen))?;
    let mut q = queue.try_borrow_mut_data()?;
    let (head, tail, boundary, btree) = (rd(&q, Q_HEAD), rd(&q, Q_TAIL), rd(&q, Q_BOUNDARY), rd(&q, Q_BTREE));
    require!(!(btree < g && head < boundary), VpError::CheckpointDraining);
    wr(&mut q, Q_BOUNDARY, tail);
    wr(&mut q, Q_BTREE, g);
    drop(q);
    {
        let mut t = cur.try_borrow_mut_data()?;
        wr(&mut t, T_CLOSED, 1);
        if head == tail && rd(&t, T_PHASE) == 0 {
            finalize_tree(&mut t)?;
        }
    }
    let mut c = config.try_borrow_mut_data()?;
    wr(&mut c, C_CUR_TREE, g + 1);
    Ok(next)
}

fn finalize_tree(t: &mut [u8]) -> Result<()> {
    let lc = rd(t, T_LEAVES);
    wr(t, T_FINAL, 1);
    wr(t, T_FCOUNT, lc);
    let root = rd32(t, T_ROOT);
    wr32(t, T_FROOT, &root);
    wr(t, T_FSLOT, Clock::get()?.slot);
    Ok(())
}

/// Append one leaf to the queue for `tree`; returns (seq, idx in the tree).
#[inline(never)]
fn enqueue(queue: &mut [u8], tree: &mut [u8], leaf: &[u8; 32]) -> Result<(u64, u64)> {
    let (head, tail) = (rd(queue, Q_HEAD), rd(queue, Q_TAIL));
    require!(tail - head < Q_CAP, VpError::QueueFull);
    let o = Q_ENTRIES + Q_ENTRY * (tail % Q_CAP) as usize;
    wr32(queue, o, leaf);
    wr(queue, o + 32, tail);
    wr(queue, Q_TAIL, tail + 1);
    let idx = rd(tree, T_ASSIGNED);
    require!(idx < TREE_POSITIONS, VpError::NextTreeNotOpen);
    wr(tree, T_ASSIGNED, idx + 1);
    Ok((tail, idx))
}

fn tvl_check(c: &[u8], add: u64) -> Result<()> {
    let tin = rd128(c, C_TOTAL_IN);
    let tout = rd128(c, C_TOTAL_OUT);
    let p = rd_params(c, C_P);
    require!(tin - tout + add as u128 <= p[P_TVL] as u128, VpError::TvlCap);
    Ok(())
}

// ------------------------------------------------------------------- deposit

/// rem: [config (w), vault (w), pot (w), queue (w), current tree (w), next tree (w), instructions sysvar, system,
/// fee destination (w, only when the deposit fee is nonzero)]. The log carries the value credited to the vault.
/// For a net envelope the signed fee is separate and the note funds both its face value and the private send fee.
/// D75: the era's cap sets the credit beyond the face (envelope_prepaid): F, taken by vp_deposit_envelope, or 3F,
/// taken by vp_deposit_envelope_prepaid, which also signs the credit (`expected_credit`, face + 3F). Each instruction
/// is refused in the other era, so a quote never lands as a note of another value.
pub fn deposit<'info>(signer: &Ai<'info>, rem: &[Ai<'info>], door: u64, expected_fee: Option<u64>, expected_credit: Option<u64>, x: [u64; 4]) -> Result<()> {
    require!(rem.len() >= 8, VpError::Account);
    let (config, vault, pot, queue, cur, next, ixs, system) = (&rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7]);
    let era = cfg_era(config)?;
    let p;
    let fee;
    let value;
    {
        let c = config.try_borrow_data()?;
        require!(rd(&c, C_PAUSED) & DEPOSITS_PAUSED == 0, VpError::Paused);
        require!(rd(&c, C_CLOSED) == 0, VpError::EraClosed);
        chk_key(vault, &stored_key(&c, C_VAULT), M_VLT, era)?;
        chk_key(pot, &stored_key(&c, C_POT), M_POT, era)?;
        chk_key(queue, &stored_key(&c, C_QUEUE), M_QUE, era)?;
        p = rd_params(&c, C_P);
        let n = p[P_NDOORS] as usize;
        require!(p[P_DOORS..P_DOORS + n].contains(&door), VpError::Door);
        require!(expected_fee.is_some() == net_envelope_doors(&p), VpError::Door);
        fee = deposit_fee(door, rd(&c, C_DFEE));
        value = match expected_fee {
            Some(quote) => {
                require!(fee == quote, VpError::DepositFeeChanged);
                require!(p[P_F] == 650_000, VpError::ConfigInvariant);
                let prepaid = envelope_prepaid(&p).ok_or(error!(VpError::ConfigInvariant))?;
                let credit = door.checked_add(prepaid).ok_or(error!(VpError::ValueBound))?;
                match expected_credit {
                    None => require!(prepaid == p[P_F], VpError::DepositCreditChanged),
                    Some(signed) => require!(prepaid == 3 * p[P_F] && signed == credit, VpError::DepositCreditChanged),
                }
                require!(credit <= p[P_CNOTE], VpError::ValueBound);
                credit
            }
            None => {
                require!(expected_credit.is_none(), VpError::DepositCreditChanged);
                door - fee
            }
        };
        tvl_check(&c, value)?;
    }
    one_deposit(ixs)?;
    let xd = canonical4(&x)?;
    let target = place(config, queue, cur, next, era)?;
    pay(signer, vault, system, value)?;
    pay(signer, pot, system, KAPPA)?;
    if fee > 0 {
        let destination = rem.get(8).ok_or(error!(VpError::Account))?;
        if config.data_len() == CFG_FEE_RESERVE_SIZE {
            fee_reserve::check(destination, era)?;
        } else {
            require!(*destination.key == crate::fee::TREASURY_AUTHORITY, VpError::Account);
        }
        pay(signer, destination, system, fee)?;
    }
    let (seq, idx, leaf);
    {
        let mut q = queue.try_borrow_mut_data()?;
        let mut t = target.try_borrow_mut_data()?;
        let s = rd(&q, Q_TAIL);
        let l = x.as_slice();
        let m = [value, p[P_ASSET], 1, s, 0, 0, 0, l[0], l[1], l[2], l[3], 0, 0, 0, 0, 0, 0, 0, 0];
        let lf = hash_elements(Domain::sponge(262).unwrap(), &m).map_err(|_| error!(VpError::NonCanonical))?;
        leaf = lf.to_bytes();
        let r = enqueue(&mut q, &mut t, &leaf)?;
        seq = r.0;
        idx = r.1;
    }
    let tree_g;
    {
        let mut c = config.try_borrow_mut_data()?;
        let tin = rd128(&c, C_TOTAL_IN);
        wr128(&mut c, C_TOTAL_IN, tin + value as u128);
        tree_g = rd(&c, C_CUR_TREE);
    }
    let mut log = Vec::with_capacity(7 + 8 + 8 + 32 + 32 + 8);
    log.extend_from_slice(b"P1V2DEP");
    log.extend_from_slice(&seq.to_le_bytes());
    log.extend_from_slice(&value.to_le_bytes());
    log.extend_from_slice(&xd.to_bytes());
    log.extend_from_slice(&leaf);
    log.extend_from_slice(&(tree_g as u32).to_le_bytes());
    log.extend_from_slice(&(idx as u32).to_le_bytes());
    sol_log_data(&[&log]);
    Ok(())
}

/// Exactly one instruction creating a deposit leaf in the transaction, at top level.
fn one_deposit(ixs: &Ai) -> Result<()> {
    require!(get_stack_height() == 1, VpError::OneDeposit);
    require!(ixs.key == &anchor_lang::solana_program::sysvar::instructions::ID, VpError::OneDeposit);
    let discs = [
        <crate::instruction::VpDeposit as anchor_lang::Discriminator>::DISCRIMINATOR,
        <crate::instruction::VpDepositEnvelope as anchor_lang::Discriminator>::DISCRIMINATOR,
        <crate::instruction::VpDepositEnvelopePrepaid as anchor_lang::Discriminator>::DISCRIMINATOR,
        #[cfg(not(feature = "mainnet"))] <crate::instruction::VpMigrateV1 as anchor_lang::Discriminator>::DISCRIMINATOR,
        #[cfg(not(feature = "mainnet"))] <crate::instruction::VpSweepMigrate as anchor_lang::Discriminator>::DISCRIMINATOR,
    ];
    let mut n = 0;
    let mut i = 0usize;
    while let Ok(ix) = load_instruction_at_checked(i, ixs) {
        if ix.program_id == crate::ID && ix.data.len() >= 8 && discs.iter().any(|d| &ix.data[..8] == *d) {
            n += 1;
        }
        i += 1;
    }
    require!(n == 1, VpError::OneDeposit);
    Ok(())
}

// --------------------------------------------------------------------- flush

/// rem: [config, pot (w), queue (w), tree of the queue head (w)]
pub fn flush<'info>(signer: &Ai<'info>, rem: &[Ai<'info>]) -> Result<()> {
    require!(rem.len() >= 4, VpError::Account);
    let (config, pot, queue, tree) = (&rem[0], &rem[1], &rem[2], &rem[3]);
    let era = cfg_era(config)?;
    let cur_g;
    {
        let c = config.try_borrow_data()?;
        chk_key(pot, &stored_key(&c, C_POT), M_POT, era)?;
        chk_key(queue, &stored_key(&c, C_QUEUE), M_QUE, era)?;
        cur_g = rd(&c, C_CUR_TREE);
    }
    let (head, tail, boundary, btree) = {
        let q = queue.try_borrow_data()?;
        (rd(&q, Q_HEAD), rd(&q, Q_TAIL), rd(&q, Q_BOUNDARY), rd(&q, Q_BTREE))
    };
    let (g, end) = if head < boundary { (btree, boundary) } else { (cur_g, tail) };
    chk_key(tree, &tree_key(era, g), M_TRE, era)?;
    let avail = end - head;
    let done = {
        let q = queue.try_borrow_data()?;
        let mut t = tree.try_borrow_mut_data()?;
        let leaf = |j: u64| rd32(&q, Q_ENTRIES + Q_ENTRY * ((head + j) % Q_CAP) as usize);
        // at most FLUSH_PERMS Poseidon2 permutations per transaction (95,462 CU
        // each, measured on SBF), so a flush fits 1,400,000 CU deterministically
        let mut used = 0u64;
        let mut budget = |n: u64| {
            if used + n <= FLUSH_PERMS {
                used += n;
                true
            } else {
                false
            }
        };
        ctree::step(&mut t, avail, &leaf, &mut budget)?
    };
    if let Some(size) = done {
        {
            let mut q = queue.try_borrow_mut_data()?;
            wr(&mut q, Q_HEAD, head + size);
        }
        let (root, rc, closed, lc, assigned) = {
            let t = tree.try_borrow_data()?;
            (rd32(&t, T_ROOT), rd(&t, T_ROOT_COUNT), rd(&t, T_CLOSED), rd(&t, T_LEAVES), rd(&t, T_ASSIGNED))
        };
        if closed == 1 && lc == assigned {
            finalize_tree(&mut tree.try_borrow_mut_data()?)?;
        }
        move_lamports(pot, signer, KAPPA * size)?;
        let floor = rent(POT_SIZE)? + KAPPA * (tail - head - size);
        require!(pot.lamports() >= floor, VpError::Floor);
        let mut log = Vec::with_capacity(7 + 4 + 8 + 32);
        log.extend_from_slice(b"P1V2FLB");
        log.extend_from_slice(&(g as u32).to_le_bytes());
        log.extend_from_slice(&rc.to_le_bytes());
        log.extend_from_slice(&root);
        sol_log_data(&[&log]);
    }
    Ok(())
}

/// Poseidon2 permutations one flush transaction may run (13 x 95,462 CU).
pub const FLUSH_PERMS: u64 = 13;

// ---------------------------------------------------------------- checkpoint

/// rem: [config (w), cptable (w), current tree, queue]
pub fn checkpoint<'info>(_signer: &Ai<'info>, rem: &[Ai<'info>]) -> Result<()> {
    require!(rem.len() >= 4, VpError::Account);
    let (config, cpt, cur, queue) = (&rem[0], &rem[1], &rem[2], &rem[3]);
    let era = cfg_era(config)?;
    let clock = Clock::get()?;
    let (g, n);
    {
        let c = config.try_borrow_data()?;
        chk_key(cpt, &stored_key(&c, C_CPT), M_CKP, era)?;
        chk_key(queue, &stored_key(&c, C_QUEUE), M_QUE, era)?;
        let p = rd_params(&c, C_P);
        g = rd(&c, C_CUR_TREE);
        n = rd(&c, C_CP_COUNT);
        if n > 0 {
            require!(clock.slot >= rd(&c, C_LAST_CP) + p[P_E], VpError::CheckpointEarly);
        }
    }
    {
        let q = queue.try_borrow_data()?;
        require!(!(rd(&q, Q_BTREE) < g && rd(&q, Q_HEAD) < rd(&q, Q_BOUNDARY)), VpError::CheckpointDraining);
    }
    chk_key(cur, &tree_key(era, g), M_TRE, era)?;
    let (count, root) = {
        let t = cur.try_borrow_data()?;
        (rd(&t, T_ROOT_COUNT), rd32(&t, T_ROOT))
    };
    let number = n + 1;
    {
        let mut k = cpt.try_borrow_mut_data()?;
        let rows = rd(&k, CK_ROWS);
        let o = CK_BASE + CK_ROW * ((number - 1) % rows) as usize;
        k[o..o + 4].copy_from_slice(&(g as u32).to_le_bytes());
        k[o + 4..o + 8].copy_from_slice(&(count as u32).to_le_bytes());
        wr(&mut k, o + 8, clock.slot);
        wr(&mut k, o + 16, clock.unix_timestamp as u64);
        wr(&mut k, o + 24, number);
        wr32(&mut k, o + 32, &root);
    }
    {
        let mut c = config.try_borrow_mut_data()?;
        wr(&mut c, C_LAST_CP, clock.slot);
        wr(&mut c, C_CP_COUNT, number);
    }
    let mut log = Vec::with_capacity(7 + 8 + 4 + 4 + 8 + 8 + 32);
    log.extend_from_slice(b"P1V2CKP");
    log.extend_from_slice(&number.to_le_bytes());
    log.extend_from_slice(&(g as u32).to_le_bytes());
    log.extend_from_slice(&(count as u32).to_le_bytes());
    log.extend_from_slice(&clock.slot.to_le_bytes());
    log.extend_from_slice(&clock.unix_timestamp.to_le_bytes());
    log.extend_from_slice(&root);
    sol_log_data(&[&log]);
    Ok(())
}

#[allow(dead_code)]
struct Row {
    tree: u64,
    count: u64,
    slot: u64,
    ts: i64,
    number: u64,
    root: [u8; 32],
}
#[inline(never)]
fn read_row(k: &[u8], r: u64) -> Result<Row> {
    let rows = rd(k, CK_ROWS);
    require!(r < rows, VpError::Row);
    let o = CK_BASE + CK_ROW * r as usize;
    let row = Row {
        tree: u32::from_le_bytes(k[o..o + 4].try_into().unwrap()) as u64,
        count: u32::from_le_bytes(k[o + 4..o + 8].try_into().unwrap()) as u64,
        slot: rd(k, o + 8),
        ts: rd(k, o + 16) as i64,
        number: rd(k, o + 24),
        root: rd32(k, o + 32),
    };
    require!(row.number != 0, VpError::Row);
    Ok(row)
}
fn row_of_number(k: &[u8], number: u64) -> Option<Row> {
    let rows = rd(k, CK_ROWS);
    if number == 0 {
        return None;
    }
    let r = read_row(k, (number - 1) % rows).ok()?;
    (r.number == number).then_some(r)
}

/// Bound(e, Delta) = min(P(e) - K, P(c)), c the newest checkpoint whose
/// timestamp is at most time_e - Delta (0 if none in the table); then
/// B(g, e, Delta) = clamp(Bound - g 2^22, 0, count_g(e)) (SD 7.2).
#[inline(never)]
fn bound(k: &[u8], e: &Row, k_param: u64, delta_s: u64, g: u64, count_g: u64) -> u64 {
    let pe = e.tree * TREE_POSITIONS + e.count;
    let limit = e.ts - delta_s as i64;
    let mut pc = 0u64;
    let mut n = e.number;
    while n > 0 {
        match row_of_number(k, n) {
            Some(r) if r.ts <= limit => {
                pc = r.tree * TREE_POSITIONS + r.count;
                break;
            }
            Some(_) => n -= 1,
            None => break,
        }
    }
    let b = pe.saturating_sub(k_param).min(pc);
    b.saturating_sub(g * TREE_POSITIONS).min(count_g)
}

// --------------------------------------------------------------- stage_write

/// rem: [stage PDA (w), system]
pub fn stage_write<'info>(signer: &Ai<'info>, rem: &[Ai<'info>], offset: u32, data: Vec<u8>) -> Result<()> {
    require!(rem.len() >= 2, VpError::Account);
    let (stage, system) = (&rem[0], &rem[1]);
    if stage.owner == &system_program::ID {
        create_pda(signer, stage, system, &[S_STG, signer.key.as_ref()], STG_SIZE)?;
        let mut s = stage.try_borrow_mut_data()?;
        s[0..8].copy_from_slice(M_STG);
        wr32(&mut s, STG_SUB, &signer.key.to_bytes());
    }
    require!(stage.owner == &crate::ID, VpError::Stage);
    let mut s = stage.try_borrow_mut_data()?;
    require!(&s[0..8] == M_STG && stored_key(&s, STG_SUB) == *signer.key, VpError::Stage);
    let end = offset as usize + data.len();
    require!(STG_PAYLOAD + end <= STG_SIZE, VpError::Stage);
    s[STG_PAYLOAD + offset as usize..STG_PAYLOAD + end].copy_from_slice(&data);
    let len = rd(&s, STG_LEN).max(end as u64);
    wr(&mut s, STG_LEN, len);
    Ok(())
}

// ----------------------------------------------------------------------- vjs

pub mod pi {
    pub const ROOT: usize = 0;
    pub const NF1: usize = 4;
    pub const NF2: usize = 8;
    pub const CM1: usize = 12;
    pub const CM2: usize = 16;
    pub const A: usize = 20;
    pub const V_OUT: usize = 21;
    pub const FEE: usize = 22;
    pub const C_NOTE: usize = 23;
    pub const B_DEP: usize = 24;
    pub const B_EXIT: usize = 25;
    pub const T_LO: usize = 26;
    pub const T_HI: usize = 27;
    pub const PK: usize = 28;
    pub const EXT: usize = 33;
    pub const V_MIN: usize = 37;
    pub const G: usize = 38;
    pub const ERA: usize = 39;
}

/// ext = the leading 252 bits of SHA-256("P01/v2/vjs-ext" | config | recipient
/// (zero when v_out = 0) | SHA-256(record_1) | SHA-256(record_2) | u64le(era) |
/// u32le(g)) as 4 limbs of 63 bits, MSB first.
#[inline(never)]
pub fn ext_limbs(config: &[u8; 32], recipient: &[u8; 32], rec1: &[u8], rec2: &[u8], era: u64, g: u64) -> [u64; 4] {
    let h1 = hashv(&[rec1]).to_bytes();
    let h2 = hashv(&[rec2]).to_bytes();
    let h = hashv(&[&b"P01/v2/vjs-ext"[..], &config[..], &recipient[..], &h1[..], &h2[..], &era.to_le_bytes()[..], &(g as u32).to_le_bytes()[..]]).to_bytes();
    let mut out = [0u64; 4];
    for (i, o) in out.iter_mut().enumerate() {
        let mut v = 0u64;
        for b in 0..63 {
            let bit = 63 * i + b;
            let set = (h[bit / 8] >> (7 - bit % 8)) & 1;
            v = (v << 1) | set as u64;
        }
        *o = v;
    }
    out
}

const IX_CONFIG: usize = 0;
const IX_VAULT: usize = 1;
const IX_POT: usize = 2;
const IX_QUEUE: usize = 3;
const IX_CPT: usize = 4;
const IX_ACC: usize = 5;
const IX_TREE: usize = 6;
const IX_NFT: usize = 7;
const IX_CUR: usize = 8;
const IX_NEXT: usize = 9;
const IX_STAGE: usize = 10;
const IX_RECIP: usize = 11;
const IX_SYSVAR: usize = 12;
const IX_VERIFIER: usize = 13;
const IX_BUFFER: usize = 14;
const IX_RENT_TO: usize = 15;
const IX_CONSUMER: usize = 16;
/// D12: the aggregate receipt (the verifier checks it in finalize).
const IX_AGG: usize = 17;

pub fn vjs<'info>(signer: &Ai<'info>, rem: &[Ai<'info>]) -> Result<()> {
    require!(rem.len() >= IX_AGG + N_AGG, VpError::Account);
    let config = &rem[IX_CONFIG];
    let (vault, pot, queue, cpt, acc) = (&rem[IX_VAULT], &rem[IX_POT], &rem[IX_QUEUE], &rem[IX_CPT], &rem[IX_ACC]);
    let (tree_g, nft_ai, cur, next) = (&rem[IX_TREE], &rem[IX_NFT], &rem[IX_CUR], &rem[IX_NEXT]);
    let (stage, recipient, ixs) = (&rem[IX_STAGE], &rem[IX_RECIP], &rem[IX_SYSVAR]);
    let z = nft::zeros_boxed();

    // stage: public inputs, checkpoint row, R_w, the two witnesses
    let (pi, row_ix, r_w, wit_lo, wit_hi) = {
        require!(stage.owner == &crate::ID, VpError::Stage);
        let s = stage.try_borrow_data()?;
        require!(&s[0..8] == M_STG && stored_key(&s, STG_SUB) == *signer.key, VpError::Stage);
        let len = rd(&s, STG_LEN) as usize;
        require!(len >= 360 && STG_PAYLOAD + len <= STG_SIZE, VpError::Stage);
        let b = &s[STG_PAYLOAD..STG_PAYLOAD + len];
        let pi: [u64; 40] = core::array::from_fn(|i| rd(b, 8 * i));
        let row_ix = rd(b, 320);
        let r_w = rd32(b, 328);
        let (w1, n1) = nft::parse_witness(&b[360..], &z)?;
        let (w2, _) = nft::parse_witness(&b[360 + n1..], &z)?;
        (pi, row_ix, r_w, w1, w2)
    };
    require!(pi.iter().all(|&v| v < GL_P), VpError::NonCanonical);
    let era = pi[pi::ERA];
    let g = pi[pi::G];

    // step 0: era and accounts
    chk_cfg(config, era)?;
    let c = config.try_borrow_data()?;
    let p = rd_params(&c, C_P);
    let cur_g = rd(&c, C_CUR_TREE);
    chk_key(vault, &stored_key(&c, C_VAULT), M_VLT, era)?;
    chk_key(pot, &stored_key(&c, C_POT), M_POT, era)?;
    chk_key(queue, &stored_key(&c, C_QUEUE), M_QUE, era)?;
    chk_key(cpt, &stored_key(&c, C_CPT), M_CKP, era)?;
    chk_key(acc, &stored_key(&c, C_ACC), M_ACC, era)?;
    let (tin, tout) = (rd128(&c, C_TOTAL_IN), rd128(&c, C_TOTAL_OUT));
    let (lim_epoch, lim_pay, lim_fee) = (rd(&c, C_LIM_EPOCH), rd(&c, C_LIM_PAY), rd(&c, C_LIM_FEE));
    let share = rd(&c, C_TSHARE);
    let paused_word = rd(&c, C_PAUSED);
    drop(c);
    // the spend brake (2026-11-03; in unix seconds since D5 of 2026-11-04): every VJS is refused until the
    // brake's end time, and under a negative clock
    let clock = Clock::get()?;
    let braked = brake_active(paused_word, clock.unix_timestamp).ok_or_else(|| error!(VpError::BrakeState))?;
    require!(!braked, VpError::SpendBrake);
    require!(g <= cur_g, VpError::TreeIndex);
    chk_key(tree_g, &tree_key(era, g), M_TRE, era)?;
    let (tree_nft, t_final, t_froot, t_fcount) = {
        let t = tree_g.try_borrow_data()?;
        require!(rd(&t, T_G) == g, VpError::TreeIndex);
        (stored_key(&t, T_NFT), rd(&t, T_FINAL), rd32(&t, T_FROOT), rd(&t, T_FCOUNT))
    };
    chk_key(nft_ai, &tree_nft, M_NFT, era)?;
    require!(rd(&nft_ai.try_borrow_data()?, nft::N_G) == g, VpError::TreeIndex);
    if g == cur_g {
        require!(cur.key == tree_g.key, VpError::Account);
    }

    // steps 2 and 3: the checkpoint row of the proof's epoch, the pins
    let pk_zero = check_row(cpt, row_ix, &pi, &p, g, t_final, &t_froot, t_fcount, clock.slot)?;
    require!(pi[pi::V_MIN] == p[P_VMIN], VpError::Pinned);
    require!(pi[pi::FEE] == p[P_F] && pi[pi::C_NOTE] == p[P_CNOTE] && pi[pi::A] == p[P_ASSET], VpError::Pinned);

    // step 6: v_out and the recipient
    let v_out = pi[pi::V_OUT];
    let fee = pi[pi::FEE];
    if v_out > 0 {
        require!(v_out < V40, VpError::ValueBound);
        require!(v_out >= p[P_VEXIT] && v_out % EXIT_GRID == 0, VpError::VOut);
        require!(recipient.owner != &crate::ID, VpError::Recipient);
        for i in [IX_CONFIG, IX_VAULT, IX_POT, IX_QUEUE, IX_CPT, IX_ACC, IX_TREE, IX_NFT, IX_CUR, IX_NEXT, IX_STAGE] {
            require!(recipient.key != rem[i].key, VpError::Recipient);
        }
    }

    // step 7: ext, from the records read from the buffer BEFORE the CPI
    let verifier = &rem[IX_VERIFIER];
    let buffer = &rem[IX_BUFFER];
    require!(verifier.key == &VERIFIER_V2 && buffer.owner == &VERIFIER_V2, VpError::Verifier);
    let (rec_hash, ext, leased) = {
        let b = buffer.try_borrow_data()?;
        require!(b.len() == BUF_SIZE, VpError::Verifier);
        // WP10c: whether a lease record follows the aggregate, read now: the CPI below closes a per-flow buffer
        let leased = b[48] & 2 != 0;
        let r1 = &b[BUF_REC0..BUF_REC0 + REC_LEN];
        let r2 = &b[BUF_REC1..BUF_REC1 + REC_LEN];
        let rcp = if v_out > 0 { recipient.key.to_bytes() } else { [0u8; 32] };
        (hashv(&[r1, r2]).to_bytes(), ext_limbs(&config.key.to_bytes(), &rcp, r1, r2, era, g), leased)
    };
    require!(pi[pi::EXT..pi::EXT + 4] == ext, VpError::Ext);

    // step 8: turnstile and limiter
    require!(tout + v_out as u128 + fee as u128 <= tin, VpError::Turnstile);
    let epoch = clock.slot / p[P_E];
    let (lp, lf) = if epoch == lim_epoch { (lim_pay, lim_fee) } else { (0, 0) };
    require!(lp + v_out <= p[P_LOUT], VpError::LimitOut);
    require!(lf + fee <= p[P_LFEE], VpError::LimitFee);

    // step 9: fixed compute-budget instructions
    compute_budget(ixs, p[P_CULIM], p[P_CUPRICE])?;

    // step 5: the combined nullifier insert into g's nullifier tree
    let nf1 = nf_value(&pi[pi::NF1..pi::NF1 + 4]);
    let nf2 = nf_value(&pi[pi::NF2..pi::NF2 + 4]);
    require!(nf1 != nf2, VpError::SameNullifier);
    let nf_before = rd(&nft_ai.try_borrow_data()?, nft::N_NEXT);
    {
        let mut n = nft_ai.try_borrow_mut_data()?;
        nft::insert_pair(&mut n, &nf1, &nf2, &r_w, &wit_lo, &wit_hi, &z)?;
    }

    // step 5b: queue room and the current tree's room
    {
        let q = queue.try_borrow_data()?;
        require!(rd(&q, Q_TAIL) - rd(&q, Q_HEAD) + 2 <= Q_CAP, VpError::QueueFull);
    }
    let cur_ai = if g == cur_g { tree_g } else { cur };
    let target = place(config, queue, cur_ai, next, era)?;

    // phase 2 by CPI (closes the per-flow buffer or releases the lease)
    let digest = finalize_cpi(signer, rem, &pi)?;
    // step 4: PK not zero (a claim): PK's Ed25519 signature over the statement digest
    if !pk_zero {
        claim_sig(ixs, &pi[pi::PK..pi::PK + 5], &digest)?;
    }
    // WP10c: the two nullifier reservations, made by this submitter, follow the aggregate (and the lease record)
    {
        let at = IX_AGG + N_AGG + leased as usize;
        require!(rem.len() >= at + 2, VpError::Reservation);
        reserve::consume(signer, &rem[at], &rem[at + 1], era, &nf1, &nf2)?;
    }

    // payouts: v_out to the recipient; F as 2 kappa to the pot, the treasury share (point 19, 0 at launch) to
    // TREASURY_AUTHORITY, named as the last account only when the share is not 0, and the rest to the submitter
    if v_out > 0 {
        move_lamports(vault, recipient, v_out)?;
    }
    move_lamports(vault, pot, 2 * KAPPA)?;
    require!(share <= fee - 2 * KAPPA, VpError::ConfigInvariant);
    if share > 0 {
        let treasury = rem.last().ok_or(error!(VpError::Account))?;
        require!(*treasury.key == crate::fee::TREASURY_AUTHORITY, VpError::Account);
        move_lamports(vault, treasury, share)?;
    }
    move_lamports(vault, signer, fee - 2 * KAPPA - share)?;
    let (tin2, tout2) = {
        let mut c = config.try_borrow_mut_data()?;
        let tout2 = tout + v_out as u128 + fee as u128;
        wr128(&mut c, C_TOTAL_OUT, tout2);
        wr(&mut c, C_LIM_EPOCH, epoch);
        wr(&mut c, C_LIM_PAY, lp + v_out);
        wr(&mut c, C_LIM_FEE, lf + fee);
        (rd128(&c, C_TOTAL_IN), tout2)
    };
    require!(vault.lamports() as u128 >= rent(VLT_SIZE)? as u128 + (tin2 - tout2), VpError::Floor);

    // queue the two outputs for the current tree
    let cm1 = canonical4(&[pi[12], pi[13], pi[14], pi[15]])?.to_bytes();
    let cm2 = canonical4(&[pi[16], pi[17], pi[18], pi[19]])?.to_bytes();
    let (s1, i1, s2, i2, out_g) = {
        let mut q = queue.try_borrow_mut_data()?;
        let mut t = target.try_borrow_mut_data()?;
        let (s1, i1) = enqueue(&mut q, &mut t, &cm1)?;
        let (s2, i2) = enqueue(&mut q, &mut t, &cm2)?;
        (s1, i1, s2, i2, rd(&t, T_G))
    };

    vjs_effects(acc, &pi, g, &cm1, &cm2, &rec_hash, out_g, i1, i2, s1, s2, nf_before)
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn vjs_effects(acc: &Ai, pi: &[u64; 40], g: u64, cm1: &[u8; 32], cm2: &[u8; 32], rec_hash: &[u8; 32], out_g: u64, i1: u64, i2: u64, s1: u64, s2: u64, nf_before: u64) -> Result<()> {
    // accumulator
    {
        let mut a = acc.try_borrow_mut_data()?;
        let index = rd(&a, A_INDEX);
        let prev = rd32(&a, A_ACC);
        let nf1b = canonical4(&[pi[4], pi[5], pi[6], pi[7]])?.to_bytes();
        let nf2b = canonical4(&[pi[8], pi[9], pi[10], pi[11]])?.to_bytes();
        let next_acc = hashv(&[&prev[..], &index.to_le_bytes()[..], &(g as u32).to_le_bytes()[..], &cm1[..], &cm2[..], &rec_hash[..], &nf1b[..], &nf2b[..]]).to_bytes();
        wr32(&mut a, A_ACC, &next_acc);
        wr(&mut a, A_INDEX, index + 1);
        if (index + 1) % 4096 == 0 {
            let h = rd(&a, A_SNAP_HEAD);
            let o = A_SNAPS + 40 * (h % 64) as usize;
            wr(&mut a, o, index + 1);
            wr32(&mut a, o + 8, &next_acc);
            wr(&mut a, A_SNAP_HEAD, h + 1);
        }
    }

    let mut log = Vec::with_capacity(7 + 4 + 128 + 4 + 8 + 16 + 64 + 8);
    log.extend_from_slice(b"P1V2VJS");
    log.extend_from_slice(&(g as u32).to_le_bytes());
    for k in [pi::NF1, pi::NF2, pi::CM1, pi::CM2] {
        log.extend_from_slice(&canonical4(&[pi[k], pi[k + 1], pi[k + 2], pi[k + 3]])?.to_bytes());
    }
    log.extend_from_slice(&(out_g as u32).to_le_bytes());
    log.extend_from_slice(&(i1 as u32).to_le_bytes());
    log.extend_from_slice(&(i2 as u32).to_le_bytes());
    log.extend_from_slice(&s1.to_le_bytes());
    log.extend_from_slice(&s2.to_le_bytes());
    log.extend_from_slice(rec_hash);
    log.extend_from_slice(&nf_before.to_le_bytes());
    sol_log_data(&[&log]);
    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn check_row(cpt: &Ai, row_ix: u64, pi: &[u64; 40], p: &[u64; N_PARAMS], g: u64, t_final: u64, t_froot: &[u8; 32], t_fcount: u64, slot: u64) -> Result<bool> {
        let k = cpt.try_borrow_data()?;
        let e = read_row(&k, row_ix)?;
        require!(pi[pi::T_LO] == e.slot, VpError::Window);
        require!(pi[pi::T_HI] == e.slot + p[P_W], VpError::Window);
        require!(e.slot <= slot && slot <= e.slot + p[P_W], VpError::Window);
        require!(g <= e.tree, VpError::Root);
        let (root, count_g) = if g == e.tree {
            (e.root, e.count)
        } else {
            require!(t_final == 1, VpError::Root);
            (*t_froot, t_fcount)
        };
        let named = canonical4(&[pi[0], pi[1], pi[2], pi[3]])?.to_bytes();
        require!(named == root, VpError::Root);
        let pk_zero = pi[pi::PK..pi::PK + 5].iter().all(|&v| v == 0);
        require!(pi[pi::B_DEP] == bound(&k, &e, p[P_K], p[P_DDEP], g, count_g), VpError::Bound);
        let b_exit = if pi[pi::V_OUT] > 0 || !pk_zero { bound(&k, &e, p[P_K], p[P_DEXIT], g, count_g) } else { count_g };
        require!(pi[pi::B_EXIT] == b_exit, VpError::Bound);
        // step 4: the D-V13 switch: PK not zero only when claims are on
        require!(pk_zero || p[P_CLAIMS] == 1, VpError::PkSwitch);
        Ok(pk_zero)
}

/// SD 7.3 step 4 / 4.5: an Ed25519 precompile instruction of this transaction,
/// with its signature, key and message all inside itself, verifies PK's
/// signature over the statement digest (returned by the verifier's finalize).
/// PK is 32 bytes as 5 LE limbs: 4 of 56 bits, the top one of 32 bits.
#[inline(never)]
fn claim_sig(ixs: &Ai, pk: &[u64], digest: &[u8; 32]) -> Result<()> {
    require!(ixs.key == &anchor_lang::solana_program::sysvar::instructions::ID, VpError::ClaimSig);
    let mut key = [0u8; 32];
    for (i, &l) in pk.iter().enumerate() {
        let n = if i < 4 { 7 } else { 4 };
        require!(l >> (8 * n) == 0, VpError::ClaimSig);
        key[7 * i..7 * i + n].copy_from_slice(&l.to_le_bytes()[..n]);
    }
    let ed = pubkey!("Ed25519SigVerify111111111111111111111111111");
    let mut i = 0usize;
    while let Ok(ix) = load_instruction_at_checked(i, ixs) {
        if ix.program_id == ed && ed_signs(&ix.data, i as u16, &key, digest) {
            return Ok(());
        }
        i += 1;
    }
    err!(VpError::ClaimSig)
}

/// One signature whose offsets all point into the precompile instruction
/// itself (u16::MAX or its own index), key = `key`, message = the 32-byte `msg`.
fn ed_signs(d: &[u8], own: u16, key: &[u8; 32], msg: &[u8; 32]) -> bool {
    if d.len() < 16 || d[0] != 1 {
        return false;
    }
    let u = |o: usize| u16::from_le_bytes([d[o], d[o + 1]]);
    let here = |x: u16| x == u16::MAX || x == own;
    if !(here(u(4)) && here(u(8)) && here(u(14))) || u(12) != 32 {
        return false;
    }
    let (s, k, m) = (u(2) as usize, u(6) as usize, u(10) as usize);
    s + 64 <= d.len() && k + 32 <= d.len() && m + 32 <= d.len() && d[k..k + 32] == key[..] && d[m..m + 32] == msg[..]
}

/// Exactly one SetComputeUnitLimit(cu_limit) and, when cu_price > 0, one
/// SetComputeUnitPrice(cu_price); nothing else from the compute-budget program.
#[inline(never)]
fn compute_budget(ixs: &Ai, cu_limit: u64, cu_price: u64) -> Result<()> {
    require!(ixs.key == &anchor_lang::solana_program::sysvar::instructions::ID, VpError::ComputeBudget);
    let cb = pubkey!("ComputeBudget111111111111111111111111111111");
    let (mut nl, mut np) = (0, 0);
    let mut i = 0usize;
    while let Ok(ix) = load_instruction_at_checked(i, ixs) {
        if ix.program_id == cb {
            match ix.data.first() {
                Some(2) if ix.data.len() == 5 => {
                    require!(u32::from_le_bytes(ix.data[1..5].try_into().unwrap()) as u64 == cu_limit, VpError::ComputeBudget);
                    nl += 1;
                }
                Some(3) if ix.data.len() == 9 => {
                    require!(u64::from_le_bytes(ix.data[1..9].try_into().unwrap()) == cu_price, VpError::ComputeBudget);
                    np += 1;
                }
                _ => return err!(VpError::ComputeBudget),
            }
        }
        i += 1;
    }
    let _ = load_current_index_checked(ixs);
    require!(nl == 1 && np == (cu_price > 0) as u32, VpError::ComputeBudget);
    Ok(())
}

fn consumer_seeds() -> (Pubkey, u8) {
    pda(&[S_CONSUMER])
}

#[inline(never)]
fn finalize_cpi<'info>(signer: &Ai<'info>, rem: &[Ai<'info>], pi: &[u64; 40]) -> Result<[u8; 32]> {
    let (buffer, rent_to, consumer, verifier) = (&rem[IX_BUFFER], &rem[IX_RENT_TO], &rem[IX_CONSUMER], &rem[IX_VERIFIER]);
    let (ckey, bump) = consumer_seeds();
    require!(consumer.key == &ckey, VpError::Verifier);
    let leased = {
        let b = buffer.try_borrow_data()?;
        b[48] & 2 != 0
    };
    let mut metas = vec![
        AccountMeta::new(*buffer.key, false),
        AccountMeta::new(*rent_to.key, false),
        AccountMeta::new_readonly(*signer.key, true),
        AccountMeta::new_readonly(ckey, true),
    ];
    let mut infos = vec![buffer.clone(), rent_to.clone(), signer.clone(), consumer.clone()];
    let n = N_AGG + leased as usize;
    require!(rem.len() >= IX_AGG + n, VpError::Verifier);
    for ai in &rem[IX_AGG..IX_AGG + n] {
        metas.push(AccountMeta::new(*ai.key, false));
        infos.push(ai.clone());
    }
    infos.push(verifier.clone());
    let mut data = Vec::with_capacity(8 + 2 + 320);
    data.extend_from_slice(&hashv(&[&b"global:finalize"[..]]).to_bytes()[..8]);
    data.extend_from_slice(&CIRCUIT_VJS.to_le_bytes());
    for v in pi {
        data.extend_from_slice(&v.to_le_bytes());
    }
    invoke_signed(&Instruction { program_id: VERIFIER_V2, accounts: metas, data }, &infos, &[&[S_CONSUMER, &[bump]]])?;
    let (pid, ret) = get_return_data().ok_or(error!(VpError::Verifier))?;
    require!(pid == VERIFIER_V2 && ret.len() >= 34 && u16::from_le_bytes([ret[0], ret[1]]) == CIRCUIT_VJS, VpError::Verifier);
    Ok(ret[2..34].try_into().unwrap())
}

// -------------------------------------------------------------- expire_lease

/// rem: [config, pot (w), verifier, buffer, lease record (w), consumer PDA, then the expired nonce's leased receipts
/// 0..N_RCPT (w), or its one aggregate receipt (w) once aggregated (D12)]; the verifier checks which and refuses
/// anything else.
pub fn expire_lease<'info>(_signer: &Ai<'info>, rem: &[Ai<'info>]) -> Result<()> {
    require!(rem.len() > 6, VpError::Account);
    let held = (rem.len() - 6).min(N_RCPT);
    let (config, pot, verifier, buffer, lease, consumer) = (&rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5]);
    let era = cfg_era(config)?;
    chk_key(pot, &stored_key(&config.try_borrow_data()?, C_POT), M_POT, era)?;
    require!(verifier.key == &VERIFIER_V2, VpError::Verifier);
    let (ckey, bump) = consumer_seeds();
    require!(consumer.key == &ckey, VpError::Verifier);
    let mut metas = vec![
        AccountMeta::new_readonly(*buffer.key, false),
        AccountMeta::new(*lease.key, false),
        AccountMeta::new(*pot.key, false),
        AccountMeta::new_readonly(ckey, true),
    ];
    let mut infos = vec![buffer.clone(), lease.clone(), pot.clone(), consumer.clone()];
    for ai in &rem[6..6 + held] {
        metas.push(AccountMeta::new(*ai.key, false));
        infos.push(ai.clone());
    }
    infos.push(verifier.clone());
    let data = hashv(&[&b"global:expire_lease"[..]]).to_bytes()[..8].to_vec();
    invoke_signed(&Instruction { program_id: VERIFIER_V2, accounts: metas, data }, &infos, &[&[S_CONSUMER, &[bump]]])?;
    let (pid, ret) = get_return_data().ok_or(error!(VpError::Verifier))?;
    require!(pid == VERIFIER_V2 && ret.len() == 8, VpError::Verifier);
    let moved = u64::from_le_bytes(ret[..8].try_into().unwrap());
    let mut d = pot.try_borrow_mut_data()?;
    let s = rd(&d, POT_SURPLUS);
    wr(&mut d, POT_SURPLUS, s + moved);
    Ok(())
}

// ------------------------------------------------------- pause and config

/// rem: [config (w)]. The deposit pause (D7, 2026-11-04: its own chain). The commitment C_PAUSE_HEAD must be
/// pause_commit(sha256(preimage), brake_head): the preimage is the next link of the pause chain and `brake_head`
/// the brake chain's current head, which the commitment pins. Toggles the deposit pause and consumes the link
/// (the commitment becomes pause_commit(preimage, brake_head)). Anyone holding the link can make this call; a
/// link of the brake chain opens nothing here.
pub fn pause<'info>(_signer: &Ai<'info>, rem: &[Ai<'info>], preimage: [u8; 32], brake_head: [u8; 32]) -> Result<()> {
    let config = rem.first().ok_or(error!(VpError::Account))?;
    cfg_era(config)?;
    let mut c = config.try_borrow_mut_data()?;
    require!(pause_commit(&hashv(&[&preimage[..]]).to_bytes(), &brake_head) == rd32(&c, C_PAUSE_HEAD), VpError::PausePreimage);
    wr32(&mut c, C_PAUSE_HEAD, &pause_commit(&preimage, &brake_head));
    let p = rd(&c, C_PAUSED);
    wr(&mut c, C_PAUSED, p ^ DEPOSITS_PAUSED);
    Ok(())
}

/// rem: [config (w)]. The spend brake (2026-11-03; unix seconds since D5; its own chain and no flag since D7,
/// 2026-11-04). The commitment must be pause_commit(pause_head, sha256(preimage)): the preimage is the next link
/// of the brake chain, `pause_head` the pause chain's current head. The state alone decides (brake_step): free,
/// engage for BRAKE_SECS; engaged, release now; in the cooldown, no change. The link is consumed in all three
/// cases, so a copied or leaked link can only step the brake the way the state says, once. Refused only under a
/// clock that is not a unix time (BrakeState), and then the link is not consumed.
pub fn brake<'info>(_signer: &Ai<'info>, rem: &[Ai<'info>], preimage: [u8; 32], pause_head: [u8; 32]) -> Result<()> {
    let config = rem.first().ok_or(error!(VpError::Account))?;
    cfg_era(config)?;
    let mut c = config.try_borrow_mut_data()?;
    require!(pause_commit(&pause_head, &hashv(&[&preimage[..]]).to_bytes()) == rd32(&c, C_PAUSE_HEAD), VpError::PausePreimage);
    let (next, step) = brake_step(rd(&c, C_PAUSED), Clock::get()?.unix_timestamp).ok_or_else(|| error!(VpError::BrakeState))?;
    wr32(&mut c, C_PAUSE_HEAD, &pause_commit(&pause_head, &preimage));
    wr(&mut c, C_PAUSED, next);
    match step {
        BrakeStep::Engage => msg!("vp_brake: engaged until {}", brake_end(next)),
        BrakeStep::Release => msg!("vp_brake: released at {}", brake_end(next)),
        BrakeStep::Cooldown => msg!("vp_brake: cooldown until {}, no change", brake_end(next) + BRAKE_SECS),
    }
    Ok(())
}

/// rem: [config (w)], signer = the config authority. Devnet only: the one-time move of a config written before D7
/// (C_PAUSE_HEAD holds a plain head h of the single shared chain) to the commitment of two chains. The preimage p
/// is the next link of the old chain (sha256(p) = h); the commitment becomes pause_commit(p, brake_head), so the
/// old chain carries on as the deposit pause chain and `brake_head` starts the brake chain. The deposit pause
/// state does not change.
///
/// One time only: after it, C_PAUSE_HEAD is SHA-256 of an 82-byte message (PAUSE_TAG and two heads), and a 32-byte
/// value p' with sha256(p') equal to it would be a SHA-256 collision between messages of different lengths (about
/// 2^128 work even for an authority free to choose brake_head). So the legacy check below never passes again; and
/// before the move, neither the vp_pause check nor the vp_brake check can pass (each would need an 82-byte
/// preimage of h).
///
/// The authority signs because the old link cannot commit to a brake head: without the signature, whoever saw p in
/// flight could land it first with a brake head of their own and hold the brake chain for the era. A mainnet era
/// starts with the commitment (vp_init_era), so the mainnet build leaves this instruction out.
#[cfg(not(feature = "mainnet"))]
pub fn pause_convert<'info>(signer: &Ai<'info>, rem: &[Ai<'info>], preimage: [u8; 32], brake_head: [u8; 32]) -> Result<()> {
    let config = rem.first().ok_or(error!(VpError::Account))?;
    cfg_era(config)?;
    let mut c = config.try_borrow_mut_data()?;
    require!(stored_key(&c, C_AUTH) == *signer.key, VpError::Authority);
    require!(hashv(&[&preimage[..]]).to_bytes() == rd32(&c, C_PAUSE_HEAD), VpError::PausePreimage);
    wr32(&mut c, C_PAUSE_HEAD, &pause_commit(&preimage, &brake_head));
    Ok(())
}

/// The incoming authority signs alongside the current one. Only the authority field moves.
pub fn transfer_config_authority(authority: &Ai, rem: &[Ai]) -> Result<()> {
    require!(rem.len() == 2, VpError::Account);
    let (config, next) = (&rem[0], &rem[1]);
    cfg_era(config)?;
    let mut c = config.try_borrow_mut_data()?;
    require!(stored_key(&c, C_AUTH) == *authority.key && next.is_signer && next.key != authority.key, VpError::Authority);
    require!(rd(&c, C_PEND_AT) == 0, VpError::ConfigInvariant);
    wr32(&mut c, C_AUTH, &next.key.to_bytes());
    Ok(())
}

/// rem: [config (w)], signer = the config authority. The treasury share (point 19) is proposed with the block.
/// The change is due P_DELAY seconds after the proposal (D5, 2026-11-04), on Clock::unix_timestamp; a clock below
/// PEND_AT_MIN (or negative) is refused. A new proposal replaces a pending one and restarts its delay.
pub fn config_propose<'info>(signer: &Ai<'info>, rem: &[Ai<'info>], params: [u64; N_PARAMS], treasury_share: u64, deposit_fee_bps: u64) -> Result<()> {
    let config = rem.first().ok_or(error!(VpError::Account))?;
    cfg_era(config)?;
    let mut c = config.try_borrow_mut_data()?;
    require!(stored_key(&c, C_AUTH) == *signer.key, VpError::Authority);
    let cur = rd_params(&c, C_P);
    validate_params(&params, Some(cur[P_VMIN]))?;
    // A legacy era stays legacy. An envelope era can add the 2/3/4 SOL doors once;
    // the original six and the fee promised by outstanding links remain usable.
    // D75: a nine-door era can move once from door + F to door + 3F (cap 100 SOL + 3F, validate_params), never back:
    // a door + 3F note pays a 100 SOL face with 2F, above a door + F cap.
    let is_envelope = envelope_doors(&cur);
    require!(envelope_doors(&params) == is_envelope
        && (!is_envelope || (params[P_NDOORS] >= cur[P_NDOORS] && params[P_CNOTE] >= cur[P_CNOTE])), VpError::ConfigInvariant);
    validate_treasury_share(&params, treasury_share)?;
    validate_deposit_fee(&params, deposit_fee_bps)?;
    let now = u64::try_from(Clock::get()?.unix_timestamp).unwrap_or(0);
    require!(now >= PEND_AT_MIN, VpError::ConfigDelay);
    let at = now.checked_add(cur[P_DELAY].max(1)).ok_or_else(|| error!(VpError::ConfigDelay))?;
    wr_params(&mut c, C_PEND, &params);
    wr(&mut c, C_TSHARE_PEND, treasury_share);
    wr(&mut c, C_DFEE_PEND, deposit_fee_bps);
    wr(&mut c, C_PEND_AT, at);
    Ok(())
}

/// rem: [config (w)]; anyone, once Clock::unix_timestamp reaches C_PEND_AT. A C_PEND_AT below PEND_AT_MIN is a
/// slot written before D5 and is never applied (a new proposal replaces it).
pub fn config_apply<'info>(_signer: &Ai<'info>, rem: &[Ai<'info>]) -> Result<()> {
    let config = rem.first().ok_or(error!(VpError::Account))?;
    cfg_era(config)?;
    let mut c = config.try_borrow_mut_data()?;
    let at = rd(&c, C_PEND_AT);
    let now = u64::try_from(Clock::get()?.unix_timestamp).unwrap_or(0);
    require!(at >= PEND_AT_MIN && now >= at, VpError::ConfigDelay);
    let p = rd_params(&c, C_PEND);
    wr_params(&mut c, C_P, &p);
    let share = rd(&c, C_TSHARE_PEND);
    wr(&mut c, C_TSHARE, share);
    let dfee = rd(&c, C_DFEE_PEND);
    wr(&mut c, C_DFEE, dfee);
    wr(&mut c, C_PEND_AT, 0);
    Ok(())
}
