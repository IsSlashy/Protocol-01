//! The AIR's Poseidon2 (`p2.rs`) against p01-poseidon2. Each of the 31
//! transitions of a slot (the load, M_E(state + block); then 4 full, 22
//! partial and 4 full rounds) is the library's own step, computed with its
//! linear layers, field operations and constants in the order of
//! `permute_with`; row 31 is `p01_poseidon2::permutation::permute` of the load
//! row's state plus the block. The AIR's round constraints
//! (`constraints::round_constraints` under the period-32 selectors of
//! `constraints::periodic_at_row`) vanish on the library's rows, and one lane
//! changed by one on any transition makes that lane's constraint non-zero.

use p01_compact_v2::{Felt, MODULUS};
use p01_poseidon2::constants::{DIAG_M_1, EXT_FINAL, EXT_INIT, INTERNAL};
use p01_poseidon2::field;
use p01_poseidon2::permutation::{external_linear_layer, internal_linear_layer, permute};
use p01_transcript_v2::{Sha256, Sha2Backend as H};
use p01_vjs::constraints::{periodic_at_row, round_constraints, Periodic};
use p01_vjs::layout::{L, S, SLOT_ROWS, W_C};
use p01_vjs::p2::{slot_rows, RATE, WIDTH};

/// Canonical felts from a label (SHA-256 in counter mode, rejection sampling).
struct Stream {
    tag: Vec<u8>,
    n: u64,
}

impl Stream {
    fn new(tag: &str) -> Self {
        Stream { tag: tag.as_bytes().to_vec(), n: 0 }
    }
    fn next(&mut self) -> u64 {
        loop {
            let h = H::hashv(&[b"vjs-p2-rows", &self.tag, &self.n.to_le_bytes()]);
            self.n += 1;
            let v = u64::from_le_bytes(h[..8].try_into().unwrap());
            if v < MODULUS {
                return v;
            }
        }
    }
    fn arr<const N: usize>(&mut self) -> [u64; N] {
        core::array::from_fn(|_| self.next())
    }
}

fn felts<const N: usize>(x: &[u64; N]) -> [Felt; N] {
    x.map(Felt::from_u64_reduced)
}

fn limbs<const N: usize>(x: &[Felt; N]) -> [u64; N] {
    x.map(|v| v.as_u64())
}

/// The library's states through one permutation, the block added to the
/// rate before M_E: index 0 is the load row (the state before the block),
/// index 1 the state after M_E, index r + 1 the state after round r (r = 1 to 30).
fn library_rows(s0: &[u64; WIDTH], block: &[u64; RATE]) -> [[u64; WIDTH]; SLOT_ROWS] {
    fn full(s: &mut [u64; WIDTH], rc: &[u64; WIDTH]) {
        for (x, c) in s.iter_mut().zip(rc.iter()) {
            *x = field::pow7(field::add(*x, *c));
        }
        external_linear_layer(s);
    }
    let mut rows = [[0u64; WIDTH]; SLOT_ROWS];
    rows[0] = *s0;
    let mut s = *s0;
    for (x, b) in s.iter_mut().zip(block.iter()) {
        *x = field::add(*x, *b);
    }
    external_linear_layer(&mut s);
    let mut r = 1;
    rows[r] = s;
    for rc in EXT_INIT.iter() {
        full(&mut s, rc);
        r += 1;
        rows[r] = s;
    }
    for &c in INTERNAL.iter() {
        s[0] = field::pow7(field::add(s[0], c));
        internal_linear_layer(&mut s, &DIAG_M_1);
        r += 1;
        rows[r] = s;
    }
    for rc in EXT_FINAL.iter() {
        full(&mut s, rc);
        r += 1;
        rows[r] = s;
    }
    assert_eq!(r, SLOT_ROWS - 1, "31 steps: the load and 30 rounds");
    rows
}

fn cases() -> Vec<([u64; WIDTH], [u64; RATE])> {
    let mut v = vec![([0u64; WIDTH], [0u64; RATE]), ([MODULUS - 1; WIDTH], [MODULUS - 1; RATE])];
    let mut r = Stream::new("cases");
    for _ in 0..64 {
        v.push((r.arr(), r.arr()));
    }
    v
}

#[test]
fn each_of_the_31_transitions_of_a_slot_is_the_library_s_step_and_row_31_is_permute() {
    for (n, (s0, block)) in cases().iter().enumerate() {
        let air = slot_rows::<Felt>(&felts(s0), &felts(block));
        let lib = library_rows(s0, block);
        for (row, (a, l)) in air.iter().zip(lib.iter()).enumerate() {
            assert_eq!(limbs(a), *l, "case {n}: row {row} of the slot differs from the library's state");
        }
        let mut t = *s0;
        for (x, b) in t.iter_mut().zip(block.iter()) {
            *x = field::add(*x, *b);
        }
        permute(&mut t);
        assert_eq!(limbs(&air[SLOT_ROWS - 1]), t, "case {n}: row 31 is permute(state + block)");
    }
}

fn periodic(row: usize) -> Periodic<Felt> {
    let p = periodic_at_row(row);
    let f = Felt::from_u64_reduced;
    Periodic {
        rc: p.rc.map(f),
        load: f(p.load),
        full: f(p.full),
        part: f(p.part),
        link: f(p.link),
        acc: f(p.acc),
        hold: f(p.hold),
        dig: f(p.dig),
    }
}

#[test]
fn the_air_s_round_constraints_vanish_on_the_library_s_rows_and_see_one_lane_changed() {
    let mut r = Stream::new("constraints");
    for n in 0..12usize {
        let s0: [u64; WIDTH] = r.arr();
        let block: [u64; RATE] = r.arr();
        let lib = library_rows(&s0, &block);
        for row in 0..SLOT_ROWS - 1 {
            let per = periodic(row);
            let mut cur = [Felt::ZERO; W_C];
            let mut nxt = [Felt::ZERO; W_C];
            cur[S..S + WIDTH].copy_from_slice(&felts(&lib[row]));
            nxt[S..S + WIDTH].copy_from_slice(&felts(&lib[row + 1]));
            if row == 0 {
                cur[L..L + RATE].copy_from_slice(&felts(&block));
            }
            let c = round_constraints(&per, &cur, &nxt);
            assert!(c.iter().all(|x| x.is_zero()), "case {n}: the transition out of row {row} is not the library's");
            // One lane of the next row changed by one: that lane's constraint sees it.
            let lane = (row + n) % WIDTH;
            nxt[S + lane] += Felt::ONE;
            let c = round_constraints(&per, &cur, &nxt);
            assert!(!c[lane].is_zero(), "case {n}: row {row}: lane {lane} changed and its constraint is zero");
        }
    }
}
