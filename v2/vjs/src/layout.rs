//! The trace layout of the VJS AIR: its 61 constrained columns, its slots of
//! 32 rows and the schedule of those slots (SPEC-DELTA-V2-VALUE 5.4, with the
//! monthly-envelope branch of SPEC-DELTA-SUBSCRIPTIONS 2.7).
//!
//! Every slot runs one Poseidon2 permutation (width 12, x^7, 8 full and 22
//! partial rounds) in the same 12 state columns:
//!
//! - row 0 (the load row): the state before the block is added, and the
//!   8-felt block in the load columns;
//! - rows 1 to 30: row 1 holds M_E(state + block), then one round per row
//!   (4 full, 22 partial, 4 full);
//! - row 31 (the output row): the permutation's output.
//!
//! The transition from row 31 of slot s to row 0 of slot s + 1 is the link of
//! slot s. Everything that differs from slot to slot happens there: a fresh
//! sponge (its capacity IV), a sponge continued, a Merkle level, what the next
//! block must hold, which carried column is loaded or reset, and the compare
//! of the range accumulator. The link rows that carry such events are the
//! event rows of [`EVENT_SLOTS`]; the 42 links between two Merkle levels are
//! selected by the path flag instead (the KIND column holds 2 during a path).
//!
//! The witness is `WITNESS_ROWS` = 3,844 rows (n minus the 252 mask rows of
//! profile V61, lane ext4): 87 slots of work, then idle slots that only run
//! the permutation, so that the transition zerofier excludes the 253 rows at
//! the end of the trace and nothing else. Only this count and the idle slots
//! moved from profile V48 (3,898 rows, 198 mask rows); no constraint did.

/// Constrained columns of the VJS AIR (the shape's w_c).
pub const W_C: usize = 61;

// ---- columns -----------------------------------------------------------------
/// Poseidon2 state, lanes 0..12 (rate 0..8, capacity 8..12).
pub const S: usize = 0;
/// The block absorbed at a load row (8 felts). Free on every other row.
pub const L: usize = 12;
/// nk = S_257(sk), carried from the NK slot to the end.
pub const NK: usize = 20;
/// The owner blind beta_i absorbed by T1 and by the nullifier (12 felts).
pub const BETA: usize = 24;
/// rho_i (4 felts), absorbed by the leaf and by the nullifier.
pub const RHO: usize = 36;
/// psi_i (8 felts) for an input; r'_j (8 felts) for an output.
pub const PSI: usize = 40;
/// A 4-felt carry, time-shared: T1, then X, then the leaf of an input; X' of an output.
pub const AUX: usize = 48;
/// v_i of an input, v'_j of an output.
pub const VALUE: usize = 52;
/// idx_i of an input (halved at each Merkle level); delta during the outputs.
pub const IDX: usize = 53;
/// kind_i of an input; 2 during its Merkle path (the path flag); z'_j of an output.
pub const KIND: usize = 54;
/// okind_i of an input, okind'_j of an output: 0, 1 or 2.
pub const OKIND: usize = 55;
/// rb_i of an input.
pub const RB: usize = 56;
/// The two bits of one base-4 digit of the range accumulator.
pub const D0: usize = 57;
pub const D1: usize = 58;
/// The range accumulator: 20 base-4 digits (40 bits), the most significant at row 0.
pub const RACC: usize = 59;
/// The running balance: + v_i, - v'_j, - delta; equals v_out + fee at the end.
pub const BAL: usize = 60;

const _: () = assert!(BAL + 1 == W_C);

// ---- rows ----------------------------------------------------------------------
/// Rows of one slot.
pub const SLOT_ROWS: usize = 32;
/// Rows of the trace (profile V61).
pub const TRACE_ROWS: usize = 4_096;
/// The witness rows. Profile V61 leaves 252 mask rows (4q + 2e at q = 61,
/// e = 4; `ProfileV61::MAX_WITNESS_ROWS`, which `air.rs` holds this to).
pub const WITNESS_ROWS: usize = 3_844;
/// Slots with at least one witness row (the last one, 120, has 4).
pub const SLOTS: usize = WITNESS_ROWS.div_ceil(SLOT_ROWS);
/// Slots whose 32 rows are all witness rows.
pub const FULL_SLOTS: usize = WITNESS_ROWS / SLOT_ROWS;
/// Slots of work: NK 1, two inputs of 37, two outputs of 6.
pub const WORK_SLOTS: usize = 1 + 2 * INPUT_SLOTS + 2 * OUTPUT_SLOTS;
/// Slots of one input: T1 3, T2 2, X 3, L 3, nf 4, path 22.
pub const INPUT_SLOTS: usize = 37;
/// Slots of one output: X' 3, L' 3.
pub const OUTPUT_SLOTS: usize = 6;
/// Merkle levels.
pub const DEPTH: usize = 22;

const _: () = assert!(WORK_SLOTS == 87 && SLOTS == 121 && FULL_SLOTS == 120);
const _: () = assert!(WORK_SLOTS * SLOT_ROWS == 2_784);
const _: () = assert!(WITNESS_ROWS == 3_844 && TRACE_ROWS - WITNESS_ROWS == 252);
const _: () = assert!(WITNESS_ROWS - FULL_SLOTS * SLOT_ROWS == 4);

/// Row 0 of slot `s`.
pub const fn load_row(s: usize) -> usize {
    s * SLOT_ROWS
}
/// Row 31 of slot `s`: the output row, where the link of slot s starts.
pub const fn link_row(s: usize) -> usize {
    s * SLOT_ROWS + SLOT_ROWS - 1
}

/// Rows of the round structure inside a slot.
pub const ROW_LOAD: usize = 0;
pub const ROW_FULL1: [usize; 4] = [1, 2, 3, 4];
pub const ROW_PART_FIRST: usize = 5;
pub const ROW_PART_LAST: usize = 26;
pub const ROW_FULL2: [usize; 4] = [27, 28, 29, 30];
pub const ROW_LINK: usize = 31;
/// Range digits d_0 .. d_19 sit in rows 0..20 of a slot; the accumulator
/// holds its 40-bit value from row 19 to row 31.
pub const DIGIT_ROWS: usize = 20;
/// Bits a range check covers: 20 digits of 2 bits.
pub const RANGE_BITS: u32 = 40;

// ---- slot schedule ---------------------------------------------------------------
/// What a slot computes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Slot {
    /// nk = S_257(sk).
    Nk,
    /// Input i (0 or 1), sub-slot k of its 37 (T1 0..3, T2 3..5, X 5..8, L 8..11, nf 11..15, path 15..37).
    In(u8, u8),
    /// Output j (0 or 1), sub-slot k of its 6 (X' 0..3, L' 3..6).
    Out(u8, u8),
    /// No work: the permutation of whatever the state and the block hold.
    Idle,
}

/// Sub-slots of an input.
pub mod sub {
    pub const T1A: u8 = 0;
    pub const T1B: u8 = 1;
    pub const T1C: u8 = 2;
    pub const T2A: u8 = 3;
    pub const T2B: u8 = 4;
    pub const XA: u8 = 5;
    pub const XB: u8 = 6;
    pub const XC: u8 = 7;
    pub const LA: u8 = 8;
    pub const LB: u8 = 9;
    pub const LC: u8 = 10;
    pub const NFA: u8 = 11;
    pub const NFB: u8 = 12;
    pub const NFC: u8 = 13;
    pub const NFD: u8 = 14;
    /// Merkle level l is sub-slot P0 + l.
    pub const P0: u8 = 15;
    pub const P21: u8 = 36;
    /// Sub-slots of an output.
    pub const OXA: u8 = 0;
    pub const OXB: u8 = 1;
    pub const OXC: u8 = 2;
    pub const OLA: u8 = 3;
    pub const OLB: u8 = 4;
    pub const OLC: u8 = 5;
}

/// The slot where input i starts.
pub const fn input_base(i: usize) -> usize {
    1 + i * INPUT_SLOTS
}
/// The slot where output j starts.
pub const fn output_base(j: usize) -> usize {
    1 + 2 * INPUT_SLOTS + j * OUTPUT_SLOTS
}

pub const fn slot(s: usize) -> Slot {
    if s == 0 {
        Slot::Nk
    } else if s < input_base(1) {
        Slot::In(0, (s - input_base(0)) as u8)
    } else if s < output_base(0) {
        Slot::In(1, (s - input_base(1)) as u8)
    } else if s < output_base(1) {
        Slot::Out(0, (s - output_base(0)) as u8)
    } else if s < WORK_SLOTS {
        Slot::Out(1, (s - output_base(1)) as u8)
    } else {
        Slot::Idle
    }
}

/// The two idle links whose next load rows pin the public inputs that no other
/// constraint reads unconditionally (C12).
pub const PIN_SLOTS: [usize; 2] = [WORK_SLOTS, WORK_SLOTS + 1];

/// Slots whose link carries per-slot events (every link except the 42 between
/// two Merkle levels, which the path flag selects, and the idle links other
/// than the two pin links).
pub const EVENT_SLOTS: [usize; 47] = event_slots();

const fn event_slots() -> [usize; 47] {
    let mut out = [0usize; 47];
    let mut n = 0;
    let mut s = 0;
    while s <= PIN_SLOTS[1] {
        if is_event_link(s) {
            out[n] = s;
            n += 1;
        }
        s += 1;
    }
    assert!(n == 47);
    out
}

/// Whether the link of slot `s` carries per-slot events.
pub const fn is_event_link(s: usize) -> bool {
    match slot(s) {
        Slot::Nk => true,
        // The links out of P0..P20 are the path's own (the path flag).
        Slot::In(_, k) => !(k >= sub::P0 && k < sub::P21),
        Slot::Out(_, _) => true,
        Slot::Idle => s == PIN_SLOTS[0] || s == PIN_SLOTS[1],
    }
}

/// Event rows: row 0 (the NK slot's boundary), then the link rows of
/// [`EVENT_SLOTS`] in order. `EVENT_ROWS[0] == 0`.
pub const EVENT_ROWS: [usize; 48] = event_rows();
pub const NUM_EVENT_ROWS: usize = 48;

const fn event_rows() -> [usize; 48] {
    let mut out = [0usize; 48];
    let mut i = 0;
    while i < 47 {
        out[i + 1] = link_row(EVENT_SLOTS[i]);
        i += 1;
    }
    out
}

/// The index in [`EVENT_ROWS`] of the link of slot `s` (it must be an event link).
pub const fn event_index_of_link(s: usize) -> usize {
    let mut i = 0;
    while i < 47 {
        if EVENT_SLOTS[i] == s {
            return i + 1;
        }
        i += 1;
    }
    panic!("not an event link");
}

// Every event row is a witness row, and so is the row after it (the link
// reads row 0 of the next slot): the last one is the second pin link.
const _: () = assert!(link_row(PIN_SLOTS[1]) + 1 < WITNESS_ROWS);

// ---- carried columns and the links where each is reset -----------------------------
/// A group of carried columns that share their reset links. Inside a slot every
/// carried column keeps its value; at a link it keeps it unless the link is in
/// the group's reset set (it is then free, or loaded by an event).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CarryGroup {
    pub start: usize,
    pub len: usize,
    /// Slots whose link resets the group.
    pub resets: &'static [usize],
    /// IDX only: also free at the links between two Merkle levels (halved there).
    pub path_free: bool,
}

const IN0: usize = input_base(0);
const IN1: usize = input_base(1);
const OUT0: usize = output_base(0);
const OUT1: usize = output_base(1);

/// Links into T1a of each input (the link of the slot before it).
const INTO_T1A: [usize; 2] = [IN0 - 1, IN1 - 1];
/// Links into X'a of each output.
const INTO_OXA: [usize; 2] = [OUT0 - 1, OUT1 - 1];
const NFD_OUT: [usize; 2] = [IN0 + sub::NFD as usize, IN1 + sub::NFD as usize];

pub const CARRY_GROUPS: [CarryGroup; 11] = [
    CarryGroup { start: NK, len: 4, resets: &[0], path_free: false },
    CarryGroup { start: BETA, len: 12, resets: &INTO_T1A, path_free: false },
    CarryGroup { start: RHO, len: 4, resets: &INTO_T1A, path_free: false },
    CarryGroup { start: PSI, len: 8, resets: &[INTO_T1A[0], INTO_T1A[1], INTO_OXA[0], INTO_OXA[1]], path_free: false },
    CarryGroup {
        start: AUX,
        len: 4,
        resets: &[
            IN0 + sub::T1C as usize,
            IN0 + sub::XC as usize,
            IN0 + sub::LC as usize,
            IN1 + sub::T1C as usize,
            IN1 + sub::XC as usize,
            IN1 + sub::LC as usize,
            OUT0 + sub::OXC as usize,
            OUT1 + sub::OXC as usize,
        ],
        path_free: false,
    },
    CarryGroup { start: VALUE, len: 1, resets: &[INTO_T1A[0], INTO_T1A[1], INTO_OXA[0], INTO_OXA[1]], path_free: false },
    CarryGroup { start: IDX, len: 1, resets: &[INTO_T1A[0], NFD_OUT[0], INTO_T1A[1], NFD_OUT[1], INTO_OXA[0]], path_free: true },
    CarryGroup {
        start: KIND,
        len: 1,
        resets: &[INTO_T1A[0], NFD_OUT[0], INTO_T1A[1], NFD_OUT[1], INTO_OXA[0], INTO_OXA[1]],
        path_free: false,
    },
    CarryGroup { start: OKIND, len: 1, resets: &[INTO_T1A[0], INTO_T1A[1], INTO_OXA[0], INTO_OXA[1]], path_free: false },
    CarryGroup { start: RB, len: 1, resets: &INTO_T1A, path_free: false },
    CarryGroup {
        start: BAL,
        len: 1,
        resets: &[IN0 + sub::T1A as usize, IN1 + sub::T1A as usize, OUT0, OUT1, OUT1 + sub::OLB as usize],
        path_free: false,
    },
];

/// Carried columns in all.
pub const CARRIED_COLUMNS: usize = 38;

const _: () = {
    let mut n = 0;
    let mut g = 0;
    while g < CARRY_GROUPS.len() {
        n += CARRY_GROUPS[g].len;
        // every reset is an event link, so the link is a witness transition
        let mut k = 0;
        while k < CARRY_GROUPS[g].resets.len() {
            assert!(is_event_link(CARRY_GROUPS[g].resets[k]));
            k += 1;
        }
        g += 1;
    }
    assert!(n == CARRIED_COLUMNS);
};

/// The columns that are neither state, load, range nor carried: none. Every
/// constrained column has a role.
const _: () = assert!(12 + 8 + CARRIED_COLUMNS + 3 == W_C);
