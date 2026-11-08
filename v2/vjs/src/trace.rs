//! The witness builder (feature `prover`): a witness of R_VJS laid out in the
//! 61 × 3,844 witness rows of `layout.rs`, slot by slot, following the event
//! schedule of `constraints::events` (the range checks are read from it).
//!
//! [`Hooks`] let a test deviate at one step while every later step follows the
//! modified values (a block, a load-row state, a carried value, a range digit,
//! or a cell of the finished trace), so a negative test breaks exactly the
//! constraint it names (SPEC-DELTA-V2-VALUE 12.1, "prove_with_fault-style").

use alloc::boxed::Box;
use alloc::vec;
use alloc::vec::Vec;

use crate::constraints::{events, Form};
use crate::layout::*;
use crate::native::{pi, Public, Witness, D4};
use crate::p2::{self, dom, len, IV_MERKLE};
use crate::template::{self as tpl, QInputs, Quantity};
use p01_compact_v2::prover::Trace;
use p01_compact_v2::Felt;

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

/// The carried columns of one slot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Carry {
    pub nk: D4,
    pub beta: [Felt; 12],
    pub rho: D4,
    pub psi: [Felt; 8],
    pub aux: D4,
    pub value: Felt,
    pub idx: Felt,
    pub kind: Felt,
    pub okind: Felt,
    pub rb: Felt,
    pub bal: Felt,
}

impl Carry {
    const ZERO: Carry = Carry {
        nk: [Felt::ZERO; 4],
        beta: [Felt::ZERO; 12],
        rho: [Felt::ZERO; 4],
        psi: [Felt::ZERO; 8],
        aux: [Felt::ZERO; 4],
        value: Felt::ZERO,
        idx: Felt::ZERO,
        kind: Felt::ZERO,
        okind: Felt::ZERO,
        rb: Felt::ZERO,
        bal: Felt::ZERO,
    };
}

/// Deviations for negative tests. Every hook is called once per slot, in slot
/// order, before the slot's rows are computed, so the slots after it follow
/// the deviation.
#[derive(Default)]
#[allow(clippy::type_complexity)]
pub struct Hooks {
    pub block: Option<Box<dyn FnMut(usize, &mut [Felt; 8])>>,
    pub state: Option<Box<dyn FnMut(usize, &mut [Felt; 12])>>,
    pub carry: Option<Box<dyn FnMut(usize, &mut Carry)>>,
    /// The 20 digits (0..3 each, as felts) of slot s's range check.
    pub digits: Option<Box<dyn FnMut(usize, &mut [(Felt, Felt); DIGIT_ROWS])>>,
    /// The finished columns, before the public inputs are read from them.
    pub cells: Option<Box<dyn FnMut(&mut [Vec<Felt>])>>,
}

/// What the builder returns.
pub struct Built {
    pub trace: Trace,
    /// The statement: `base` with nf, cm and root read from the trace (nf and
    /// cm at their slots' outputs, root at the end of the lowest real input's
    /// path, or input 1's).
    pub public: Public,
    /// The permutation of every slot: (load-row state, block), for the
    /// proving-work checks.
    pub slots: Vec<([Felt; 12], [Felt; 8])>,
}

/// The range quantity each slot's link compares, from the event schedule.
pub fn range_schedule() -> [Option<Quantity>; SLOTS] {
    let mut out = [None; SLOTS];
    for e in 1..NUM_EVENT_ROWS {
        events(e, |_, form| {
            if let Form::Range(q) = form {
                out[EVENT_SLOTS[e - 1]] = Some(q);
            }
        });
    }
    out
}

fn iv(domain: u64, length: u64) -> [Felt; 12] {
    let mut s = [Felt::ZERO; 12];
    for (k, v) in p2::sponge_iv(domain, length).iter().enumerate() {
        s[8 + k] = f(*v);
    }
    s
}

fn iv_merkle() -> [Felt; 12] {
    let mut s = [Felt::ZERO; 12];
    for (k, v) in IV_MERKLE.iter().enumerate() {
        s[8 + k] = f(*v);
    }
    s
}

fn cat8(a: &[Felt], b: &[Felt]) -> [Felt; 8] {
    let mut o = [Felt::ZERO; 8];
    o[..a.len()].copy_from_slice(a);
    o[a.len()..a.len() + b.len()].copy_from_slice(b);
    o
}

fn pad(head: &[Felt]) -> [Felt; 8] {
    let mut o = [Felt::ZERO; 8];
    o[..head.len()].copy_from_slice(head);
    o[head.len()] = Felt::ONE;
    o
}

/// Lay `w` out for the statement `base` (its nf, cm and root are replaced by
/// the values the trace computes).
pub fn build(w: &Witness, base: &Public, hooks: &mut Hooks) -> Built {
    let mut cols: Vec<Vec<Felt>> = (0..W_C).map(|_| vec![Felt::ZERO; WITNESS_ROWS]).collect();
    let mut carry = Carry::ZERO;
    let mut slots: Vec<([Felt; 12], [Felt; 8])> = Vec::with_capacity(SLOTS);
    let mut carries: Vec<Carry> = Vec::with_capacity(SLOTS);
    let mut outs: Vec<[Felt; 12]> = Vec::with_capacity(SLOTS);
    let a = f(base.a);
    let one = Felt::ONE;
    let mut out = [Felt::ZERO; 12];
    let mut nfs = [[Felt::ZERO; 4]; 2];
    let mut cms = [[Felt::ZERO; 4]; 2];
    let mut roots = [[Felt::ZERO; 4]; 2];
    let reset_input = |c: &mut Carry, i: usize| {
        let inp = &w.inputs[i];
        c.beta = inp.beta;
        c.rho = inp.rho;
        c.psi = inp.psi;
        c.value = f(inp.v);
        c.idx = f(inp.idx as u64);
        c.kind = f(inp.kind);
        c.okind = f(inp.okind);
        c.rb = f(inp.rb);
    };
    let reset_output = |c: &mut Carry, j: usize| {
        let o = &w.outputs[j];
        c.value = f(o.v);
        c.kind = f(o.zero_flag());
        c.okind = f(o.okind);
        c.psi = o.r;
        if j == 0 {
            c.idx = f(w.delta);
        }
    };
    for s in 0..SLOTS {
        // The link into slot s (from slot s - 1, whose output is `out`), then slot s.
        let (s0, block): ([Felt; 12], [Felt; 8]) = match slot(s) {
            Slot::Nk => {
                let mut b = [Felt::ZERO; 8];
                b[..4].copy_from_slice(&w.sk);
                b[4] = one;
                (iv(dom::NK, len::NK), b)
            }
            Slot::In(i, k) => {
                let inp = &w.inputs[i as usize];
                match k {
                    sub::T1A => {
                        if i == 0 {
                            carry.nk.copy_from_slice(&out[..4]);
                        }
                        reset_input(&mut carry, i as usize);
                        (iv(dom::OWNER, len::OWNER), cat8(&carry.nk, &[inp.d, carry.beta[0], carry.beta[1], carry.beta[2]]))
                    }
                    sub::T1B => {
                        carry.bal += carry.value;
                        (out, carry.beta[3..11].try_into().unwrap())
                    }
                    sub::T1C => (out, pad(&[carry.beta[11]])),
                    sub::T2A => {
                        carry.aux.copy_from_slice(&out[..4]);
                        let domain = if carry.okind == f(2) { dom::ENVOWNER } else { dom::CLAIMOWNER };
                        (iv(domain, len::T2), cat8(&inp.pk, &inp.o_ref[..3]))
                    }
                    sub::T2B => (out, pad(&[inp.o_ref[3], inp.t_exp])),
                    sub::XA => {
                        let o: D4 = if carry.okind.is_zero() { carry.aux } else { out[..4].try_into().unwrap() };
                        (iv(dom::NOTEX, len::NOTEX), cat8(&o, &carry.psi[..4]))
                    }
                    sub::XB => (out, cat8(&carry.psi[4..], &inp.r[..4])),
                    sub::XC => (out, pad(&inp.r[4..])),
                    sub::LA => {
                        carry.aux.copy_from_slice(&out[..4]);
                        let tag = carry.kind + f(2) * carry.okind;
                        (iv(dom::LEAF, len::LEAF), cat8(&[carry.value, a, tag], &cat8(&carry.rho, &[out[0]])[..5]))
                    }
                    sub::LB => (out, cat8(&carry.aux[1..], &inp.s[..5])),
                    sub::LC => (out, pad(&inp.s[5..])),
                    sub::NFA => {
                        carry.aux.copy_from_slice(&out[..4]);
                        let (domain, b) = if carry.okind.is_zero() {
                            (dom::NF, cat8(&carry.nk, &carry.beta[..4]))
                        } else {
                            (dom::NF_CLAIM, cat8(&out[..4], &[Felt::ZERO; 4]))
                        };
                        (iv(domain, len::NF), b)
                    }
                    sub::NFB => {
                        let b: [Felt; 8] = if carry.okind.is_zero() { carry.beta[4..].try_into().unwrap() } else { [Felt::ZERO; 8] };
                        (out, b)
                    }
                    sub::NFC => (out, cat8(&carry.rho, &carry.psi[..4])),
                    sub::NFD => (out, cat8(&carry.psi[4..], &[carry.idx, f(base.g), f(base.era), one])),
                    _ => {
                        // Merkle level l = k - P0: its link halves IDX and places cur.
                        let l = (k - sub::P0) as usize;
                        let cur: D4 = if l == 0 {
                            nfs[i as usize].copy_from_slice(&out[..4]);
                            carry.kind = f(2);
                            carry.aux
                        } else {
                            out[..4].try_into().unwrap()
                        };
                        let dir = (inp.idx >> l) & 1;
                        carry.idx = f((inp.idx >> (l + 1)) as u64);
                        let sib = inp.siblings[l];
                        let b = if dir == 0 { cat8(&cur, &sib) } else { cat8(&sib, &cur) };
                        (iv_merkle(), b)
                    }
                }
            }
            Slot::Out(j, k) => {
                let o = &w.outputs[j as usize];
                match k {
                    sub::OXA => {
                        if j == 0 {
                            roots[1].copy_from_slice(&out[..4]);
                        } else {
                            cms[0].copy_from_slice(&out[..4]);
                        }
                        reset_output(&mut carry, j as usize);
                        (iv(dom::NOTEX, len::NOTEX), cat8(&o.o, &o.psi[..4]))
                    }
                    sub::OXB => {
                        carry.bal -= carry.value;
                        (out, cat8(&o.psi[4..], &carry.psi[..4]))
                    }
                    sub::OXC => (out, pad(&carry.psi[4..])),
                    sub::OLA => {
                        carry.aux.copy_from_slice(&out[..4]);
                        let nf_j = nfs[j as usize];
                        let tag = f(2) * carry.okind;
                        (iv(dom::LEAF, len::LEAF), cat8(&[carry.value, a, tag], &cat8(&nf_j, &[out[0]])[..5]))
                    }
                    sub::OLB => (out, cat8(&carry.aux[1..], &carry.psi[..5])),
                    sub::OLC => {
                        if j == 1 {
                            carry.bal -= carry.idx;
                        }
                        (out, pad(&carry.psi[5..]))
                    }
                    _ => unreachable!(),
                }
            }
            Slot::Idle => {
                if s == WORK_SLOTS {
                    cms[1].copy_from_slice(&out[..4]);
                }
                let p = base.to_felts();
                let b: [Felt; 8] = if s == PIN_SLOTS[0] + 1 {
                    [p[pi::ROOT], p[pi::ROOT + 1], p[pi::ROOT + 2], p[pi::ROOT + 3], p[pi::B_DEP], p[pi::T_LO], p[pi::T_HI], p[pi::PK]]
                } else if s == PIN_SLOTS[1] + 1 {
                    [p[pi::PK + 1], p[pi::PK + 2], p[pi::PK + 3], p[pi::PK + 4], p[pi::EXT], p[pi::EXT + 1], p[pi::EXT + 2], p[pi::EXT + 3]]
                } else {
                    [Felt::ZERO; 8]
                };
                ([Felt::ZERO; 12], b)
            }
        };
        // The path end of input 0 is the link into input 1's T1a (slot input_base(1)).
        if s == input_base(1) {
            roots[0].copy_from_slice(&outs[s - 1][..4]);
        }
        let (mut s0, mut block) = (s0, block);
        if let Some(h) = hooks.state.as_mut() {
            h(s, &mut s0);
        }
        if let Some(h) = hooks.block.as_mut() {
            h(s, &mut block);
        }
        if let Some(h) = hooks.carry.as_mut() {
            h(s, &mut carry);
        }
        let rows = p2::slot_rows(&s0, &block);
        let base_row = load_row(s);
        for (r, st) in rows.iter().enumerate() {
            let row = base_row + r;
            if row >= WITNESS_ROWS {
                break;
            }
            for k in 0..12 {
                cols[S + k][row] = st[k];
            }
        }
        cols[L..L + 8].iter_mut().enumerate().for_each(|(k, c)| c[base_row] = block[k]);
        let end = (base_row + SLOT_ROWS).min(WITNESS_ROWS);
        let rows_of_slot = base_row..end;
        for k in 0..4 {
            cols[NK + k][rows_of_slot.clone()].fill(carry.nk[k]);
            cols[RHO + k][rows_of_slot.clone()].fill(carry.rho[k]);
            cols[AUX + k][rows_of_slot.clone()].fill(carry.aux[k]);
        }
        for k in 0..12 {
            cols[BETA + k][rows_of_slot.clone()].fill(carry.beta[k]);
        }
        for k in 0..8 {
            cols[PSI + k][rows_of_slot.clone()].fill(carry.psi[k]);
        }
        cols[VALUE][rows_of_slot.clone()].fill(carry.value);
        cols[IDX][rows_of_slot.clone()].fill(carry.idx);
        cols[KIND][rows_of_slot.clone()].fill(carry.kind);
        cols[OKIND][rows_of_slot.clone()].fill(carry.okind);
        cols[RB][rows_of_slot.clone()].fill(carry.rb);
        cols[BAL][rows_of_slot].fill(carry.bal);
        out = rows[SLOT_ROWS - 1];
        slots.push((s0, block));
        carries.push(carry);
        outs.push(out);
    }
    // The dummy-index cell: L_0 on the output row of T1b holds 1/(v + okind).
    for i in 0..2 {
        let sl = input_base(i) + sub::T1B as usize;
        let c = carries[sl];
        let t = c.value + c.okind;
        cols[L][link_row(sl)] = t.inv().unwrap_or(Felt::ZERO);
    }
    // Range digits: each slot's check, compared at its link.
    let sched = range_schedule();
    let p = base.to_felts();
    for s in 0..FULL_SLOTS {
        let q = match sched[s] {
            Some(q) => {
                let c = carries[s];
                let x = QInputs {
                    value: c.value,
                    idx: c.idx,
                    kind: c.kind,
                    okind: c.okind,
                    rb: c.rb,
                    t_exp: slots.get(s + 1).map(|b| b.1[1]).unwrap_or(Felt::ZERO),
                    zero_flag: c.kind,
                    delta: c.idx,
                    b_exit: p[pi::B_EXIT],
                    b_dep: p[pi::B_DEP],
                    t_lo: p[pi::T_LO],
                    t_hi: p[pi::T_HI],
                    c_note: p[pi::C_NOTE],
                    v_min: p[pi::V_MIN],
                };
                tpl::quantity(q, &x).as_u64()
            }
            None => 0,
        };
        let mut digits = [(Felt::ZERO, Felt::ZERO); DIGIT_ROWS];
        for (j, d) in digits.iter_mut().enumerate() {
            let v = (q >> (2 * (DIGIT_ROWS - 1 - j))) & 3;
            *d = (f(v & 1), f(v >> 1));
        }
        if let Some(h) = hooks.digits.as_mut() {
            h(s, &mut digits);
        }
        let base_row = load_row(s);
        let mut acc = Felt::ZERO;
        for r in 0..SLOT_ROWS {
            if r < DIGIT_ROWS {
                let (b0, b1) = digits[r];
                cols[D0][base_row + r] = b0;
                cols[D1][base_row + r] = b1;
                acc = if r == 0 { b0 + f(2) * b1 } else { tpl::accumulate(acc, b0, b1) };
            }
            cols[RACC][base_row + r] = acc;
        }
    }
    if let Some(h) = hooks.cells.as_mut() {
        h(&mut cols);
    }
    let mut public = *base;
    public.nf = nfs;
    public.cm = cms;
    let real = (0..2).find(|&i| !w.inputs[i].is_dummy()).unwrap_or(0);
    public.root = roots[real];
    Built { trace: Trace { columns: cols }, public, slots }
}

/// A constraint that does not hold on a trace.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    /// Transition constraint `id` (`constraints::C_*`) on the transition out of `row`.
    Transition { id: usize, row: usize },
    /// Event `form` of channel `ch` at event row `row`.
    Event { form: Form, ch: usize, row: usize },
}

/// Every constraint of the AIR evaluated row by row on the witness rows (no
/// proof): what the prover's composition divides, as a list of what fails.
/// Tests use it to show that a fault breaks the constraint it names. Panics
/// unless `cols` holds W_C columns of at least WITNESS_ROWS rows.
pub fn check_trace(cols: &[Vec<Felt>], p: &Public) -> Vec<Failure> {
    assert!(cols.len() == W_C && cols.iter().all(|c| c.len() >= WITNESS_ROWS), "W_C columns of the witness rows");
    let mut fails = Vec::new();
    check_rows(cols, &p.to_felts(), |fail| {
        fails.push(fail);
        true
    });
    fails
}

/// The row check of `AirProver::rows_hold` (founder decision D21): every
/// constraint the composition divides, at each root of its zerofier, on the
/// witness rows alone (no randomness, no proof). The transitions on every row
/// 0..W - 1 (the roots of Z_T), with the period-32 columns of the row's slot
/// offset (the periodic polynomials' values at g^row), the carry groups'
/// reset products at g^row and the rows `row` and `row + 1`; then the events
/// of each event row (the root of x - g^row), with the public inputs `p`.
/// No constraint reads a mask row (A4b), so the witness rows decide every
/// value. `on_fail` sees each constraint that does not hold, in row order,
/// and returns whether to go on. Returns true when every constraint holds,
/// and false at once when `cols` is not W_C columns of at least WITNESS_ROWS
/// rows.
pub fn check_rows(cols: &[Vec<Felt>], p: &[Felt; pi::COUNT], mut on_fail: impl FnMut(Failure) -> bool) -> bool {
    use crate::constraints::{self as c, periodic_at_row, Periodic};
    if cols.len() != W_C || cols.iter().any(|c| c.len() < WITNESS_ROWS) {
        return false;
    }
    let g = crate::air::trace_generator();
    let per: [Periodic<Felt>; SLOT_ROWS] = core::array::from_fn(|r| {
        let pr = periodic_at_row(r);
        Periodic {
            rc: pr.rc.map(f),
            load: f(pr.load),
            full: f(pr.full),
            part: f(pr.part),
            link: f(pr.link),
            acc: f(pr.acc),
            hold: f(pr.hold),
            dig: f(pr.dig),
        }
    });
    let reset_pts: Vec<Vec<Felt>> =
        CARRY_GROUPS.iter().map(|grp| grp.resets.iter().map(|&s| g.exp(link_row(s) as u64)).collect()).collect();
    let mut holds = true;
    let mut cur = [Felt::ZERO; W_C];
    let mut nxt = [Felt::ZERO; W_C];
    // x = g^row.
    let mut x = Felt::ONE;
    for row in 0..WITNESS_ROWS - 1 {
        for k in 0..W_C {
            cur[k] = cols[k][row];
            nxt[k] = cols[k][row + 1];
        }
        let reset: [Felt; CARRY_GROUPS.len()] = core::array::from_fn(|k| {
            let mut prod = Felt::ONE;
            for &r in &reset_pts[k] {
                prod *= x - r;
            }
            prod
        });
        for (id, v) in c::transition_values(&per[row % SLOT_ROWS], &reset, &cur, &nxt).iter().enumerate() {
            if !v.is_zero() {
                holds = false;
                if !on_fail(Failure::Transition { id, row }) {
                    return false;
                }
            }
        }
        for e in (0..NUM_EVENT_ROWS).filter(|&e| EVENT_ROWS[e] == row) {
            let mut stop = false;
            events(e, |ch, form| {
                if !stop && !c::eval_form(form, &cur, &nxt, p).is_zero() {
                    holds = false;
                    stop = !on_fail(Failure::Event { form, ch, row });
                }
            });
            if stop {
                return false;
            }
        }
        x *= g;
    }
    holds
}
