//! [ext4-2, D12 mutation 2026-11-04] vp_vjs paths the end-to-end suite did not land: a spend from a closed tree
//! (g below the current tree), where the outputs go to the current tree and the cur account is not the spent
//! tree. Ported from the pool-p2 lane's edges_spend_from_a_closed_tree (feat/perfect-circuits) onto this branch's
//! helpers.

use super::*;

impl Pool {
    /// As prove_with, for a note of tree `g` proved against checkpoint row `row` (of a later tree when g is a
    /// closed tree): the Merkle path over the first `count` leaves of g, B = count (K = 0, Delta = 0), v_out = 0.
    fn prove_g(&self, tag: &str, mut w: Witness, row: u64, g: u64, count: u64) -> Flow {
        let (_rt, _c, slot, _root) = self.row(row);
        let leaves = &self.leaves[g as usize][..count as usize];
        let (_, sibs) = vjs::tree(&leaves.iter().enumerate().map(|(i, l)| (i as u32, *l)).collect::<Vec<_>>());
        for inp in w.inputs.iter_mut() {
            if !inp.is_dummy() {
                inp.siblings = sibs[inp.idx as usize];
            }
        }
        let recs = records(tag);
        let mut base = launch_public(g, self.era, slot, count, 0);
        base.ext = vp::ix::ext_limbs(&self.config().to_bytes(), &[0u8; 32], &recs[..1344], &recs[1344..], self.era, g).map(f);
        let pub_ = native::derive_public(&w, &base);
        if let Err(v) = native::check(&w, &pub_) {
            panic!("{tag}: witness not in R_VJS: {v:?}");
        }
        let built = build(&w, &pub_, &mut Hooks::default());
        let st = vjs::statement::<S>(&built.public);
        let pool = pool_id().to_bytes();
        let sub = self.relayer.pubkey().to_bytes();
        let input = ProverInput { trace: &built.trace, public_inputs: &st, deployment: &pool, submitter: &sub };
        let proof = prove::<VjsAir<S>, H, _>(&input, &mut vjs::rng(&format!("wp8-{tag}"))).expect("prove");
        let digest = digest_for_proof::<S, H>(&proof, &st, &pool, &sub).unwrap();
        let mut payload = proof;
        payload.extend_from_slice(&recs);
        let pi = pub_.to_limbs();
        let nfs = [vp::ix::nf_value(&pi[4..8]), vp::ix::nf_value(&pi[8..12])];
        Flow { pi, payload, digest, row, recipient: Address::default(), nfs }
    }
}

/// A spend from a closed tree (SD 7.2 close, 7.3 step 2): tree 0 closed with an empty queue is final at once;
/// after the next checkpoint names tree 1, a note of tree 0 is spent against tree 0's final root while the outputs
/// go to tree 1, the current tree. Kills vjs `g == cur_g` -> `!=` at both of its uses (ix.rs:686 and 749): the
/// first would ask cur to be the spent tree, the second would place the outputs in the closed tree.
#[test]
fn value_pool_spend_from_a_closed_tree() {
    let mut pl = fresh_pool();
    let p = vp::launch_params();
    let al = depositor(&mut pl);
    let (sk, _) = vjs::key("e42-old");
    let mut n = deposit_note("e42-old-1sol", &sk, DOOR_1SOL, 0);
    let (_, q, _) = pl.deposit(&al, DOOR_1SOL, x_of(&n, &sk)).unwrap();
    n.idx = q as u32;
    pl.flush_all();
    // tree 0 with one free position (assigned patched), its queue empty: the next deposit closes it
    let t0 = tree_pda(0, 0);
    pl.patch(&t0, |d| d[vp::T_ASSIGNED..vp::T_ASSIGNED + 8].copy_from_slice(&((1u64 << 22) - 1).to_le_bytes()));
    let (_, _, g) = pl.deposit(&al, 5_000_000, [7, 7, 7, 7]).unwrap();
    assert_eq!(g, 1, "the deposit went to tree 1");
    let t = pl.data(&t0);
    assert_eq!((rd(&t, vp::T_CLOSED), rd(&t, vp::T_FINAL), rd(&t, vp::T_FCOUNT)), (1, 1, 1), "closed with an empty queue: final at once");
    pl.flush_all();
    pl.warp(pl.slot + 1);
    let (_, row) = pl.checkpoint();
    assert_eq!(pl.row(row).0, 1, "the row names tree 1");
    pl.warp(pl.row(row).2 + 5);
    let v = DOOR_1SOL - p[vp::P_F];
    let w = Witness { sk, inputs: [n, vjs::dummy_input("e42-old-d")], outputs: [vjs::output("e42-old-a", v - 200_000_000, 0), vjs::output("e42-old-b", 200_000_000, 0)], delta: 0 };
    let fl = pl.prove_g("e42-old", w, row, 0, 1);
    assert_eq!(fl.pi[38], 0, "the statement's g is the closed tree");
    let t1_before = rd(&pl.data(&tree_pda(0, 1)), vp::T_ASSIGNED);
    pl.land(&fl, "spend of a tree-0 note after tree 0 closed");
    assert_eq!(rd(&pl.data(&tree_pda(0, 1)), vp::T_ASSIGNED), t1_before + 2, "the outputs go to tree 1");
    assert_eq!(rd(&pl.data(&t0), vp::T_ASSIGNED), (1 << 22) - 1, "nothing more for tree 0");
    assert_eq!(rd(&pl.data(&pl.nfts[0]), nft::N_NEXT), 3, "the nullifiers in tree 0's nullifier tree");
    assert_eq!(pl.monitor(), (0, 0));
    pl.flush_all();
}
