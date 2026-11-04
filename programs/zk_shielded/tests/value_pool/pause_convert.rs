//! [ops-3 2026-11-04] D7: the one-time, devnet-only move of a config written before D7 (C_PAUSE_HEAD holds the
//! plain head of the single shared chain) to the commitment of two chains, pause_commit(pause head, brake head).

use super::*;

#[test]
fn value_pool_pause_convert() {
    let mut pl = fresh_pool();
    pl.set_time(T2026);
    let cfg = pl.config();
    let (pc, bc) = (pl.pause_chain.clone(), pl.brake_chain.clone());
    // a config as the code before D7 wrote it: the plain head, deposits paused
    pl.patch(&cfg, |d| {
        d[vp::C_PAUSE_HEAD..vp::C_PAUSE_HEAD + 32].copy_from_slice(&pc[0]);
        d[vp::C_PAUSED..vp::C_PAUSED + 8].copy_from_slice(&1u64.to_le_bytes());
    });
    let op = Keypair::new();
    pl.svm.airdrop(&op.pubkey(), 1_000_000_000).unwrap();
    let convert = |who: &Address, link: [u8; 32], bh: [u8; 32]| {
        let mut a = link.to_vec();
        a.extend_from_slice(&bh);
        vp_ix("vp_pause_convert", who, vec![AccountMeta::new(cfg, false)], &a)
    };

    // before the move, neither check opens a plain head (each needs an 82-byte preimage of it)
    let ix = pl.pause_ix(&op.pubkey(), pc[1], bc[0]);
    pl.refused(&[ix], &[&op], code::PAUSE_PRE, "vp_pause on a plain head");
    let ix = pl.brake_ix(&op.pubkey(), bc[1], pc[0]);
    pl.refused(&[ix], &[&op], code::PAUSE_PRE, "vp_brake on a plain head");
    let ix = pl.brake_ix(&op.pubkey(), pc[1], pc[0]);
    pl.refused(&[ix], &[&op], code::PAUSE_PRE, "vp_brake with the old chain's link");

    // the right link without the authority's signature: refused, so whoever sees the link in flight cannot attach a
    // brake head of their own
    let ix = convert(&op.pubkey(), pc[1], [0xEE; 32]);
    pl.refused(&[ix], &[&op], code::AUTHORITY, "the move signed by a key that is not the config authority");
    let auth = pl.payer.pubkey();
    let ix = convert(&auth, [3u8; 32], bc[0]);
    pl.refused(&[ix], &[], code::PAUSE_PRE, "the move with a wrong link");
    let ix = convert(&auth, pc[2], bc[0]);
    pl.refused(&[ix], &[], code::PAUSE_PRE, "the move skipping a link");

    let ix = convert(&auth, pc[1], bc[0]);
    let s = pl.must(&[ix], &[], "the move");
    measure(&format!("vp_pause_convert cu={}", s.cu));
    assert_eq!(pl.commitment(), vp::pause_commit(&pc[1], &bc[0]), "the old chain carries on as the pause chain");
    assert_eq!(rd(&pl.data(&cfg), vp::C_PAUSED), 1, "the deposit pause state is unchanged");

    // one time only: no 32-byte value passes the legacy check against a commitment
    for link in [pc[2], pc[1], pc[0], bc[0], bc[1], pl.commitment()] {
        let ix = convert(&auth, link, bc[0]);
        pl.refused(&[ix], &[], code::PAUSE_PRE, "a second move");
    }
    // the consumed link opens nothing any more
    let ix = pl.pause_ix(&op.pubkey(), pc[1], bc[0]);
    pl.refused(&[ix], &[&op], code::PAUSE_PRE, "the move's link in vp_pause");

    // from there the two chains work as in an era that started with the commitment
    let ix = pl.pause_ix(&op.pubkey(), pc[2], bc[0]);
    pl.must(&[ix], &[&op], "resume deposits");
    assert_eq!(rd(&pl.data(&cfg), vp::C_PAUSED), 0);
    let ix = pl.brake_ix(&op.pubkey(), bc[1], pc[2]);
    pl.must(&[ix], &[&op], "engage the brake");
    assert_eq!(rd(&pl.data(&cfg), vp::C_PAUSED) >> 1, T2026 as u64 + vp::BRAKE_SECS);
    let ix = pl.brake_ix(&op.pubkey(), bc[2], pc[2]);
    pl.must(&[ix], &[&op], "release the brake");
    assert_eq!(pl.commitment(), vp::pause_commit(&pc[2], &bc[2]));
}
