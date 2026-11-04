#!/usr/bin/env python3
"""Independent Python implementation of v2/transcript/SPEC.md (hashlib only).

Emits Rust test vectors (statement digests and a full STARK transcript run)
that p01-transcript-v2 must reproduce byte for byte.

Extension field: F_p^4 = F_p[x]/(x^4 - 7) (lane ext4, 2026-11-03), four limbs per element.

Usage: python transcript_ref.py <out_rust_vectors_file>
"""
import hashlib
import struct
import sys

P = 2**64 - 2**32 + 1


def H(*parts):
    h = hashlib.sha256()
    for x in parts:
        h.update(x)
    return h.digest()


u8 = lambda x: struct.pack("<B", x)
u16 = lambda x: struct.pack("<H", x)
u32 = lambda x: struct.pack("<I", x)
u64 = lambda x: struct.pack("<Q", x)

TRACE_COMMIT, COMPOSITION_COEFFS, QUOTIENT_COMMIT, OOD_POINT, OOD_EVALS, DEEP_COEFFS, \
    FRI_LAYER_COMMIT, FRI_FOLD, FRI_FINAL_POLY, GRINDING, QUERY_POSITIONS = range(0x10, 0x1B)


def statement_digest(version, air_id, circuit_id, deployment, submitter, salt, pis):
    for v in pis:
        assert 0 <= v < P
    return H(b"P01/v2/statement", u16(version), u16(air_id), u16(circuit_id),
             deployment, submitter, salt, u32(len(pis)), b"".join(u64(v) for v in pis))


class Transcript:
    def __init__(self, digest):
        assert len(digest) == 32
        self.s = H(b"\x01", b"P01/v2/fiat-shamir", digest)

    def absorb(self, step, rnd, data):
        self.s = H(b"\x02", self.s, u8(step), u32(rnd), u64(len(data)), data)

    class Stream:
        def __init__(self, t, step, rnd):
            self.t, self.step, self.rnd = t, step, rnd
            self.j = 0
            self.buf = []

        def chunk(self):
            if not self.buf:
                b = H(b"\x03", self.t.s, u8(self.step), u32(self.rnd), u32(self.j))
                self.j += 1
                self.buf = [int.from_bytes(b[8 * k:8 * k + 8], "little") for k in range(4)]
            return self.buf.pop(0)

        def felt(self):
            while True:
                v = self.chunk()
                if v < P:
                    return v

        def ext(self):
            # F_p^4 = F_p[x]/(x^4 - 7): four base elements, c0 first.
            return (self.felt(), self.felt(), self.felt(), self.felt())

        def index(self, n):
            r = (2**64) % n
            while True:
                v = self.chunk()
                if v < 2**64 - r:
                    return v % n

        def finish(self):
            self.t.s = H(b"\x04", self.t.s, u8(self.step), u32(self.rnd), u32(self.j))

    def exts(self, step, rnd, count):
        st = Transcript.Stream(self, step, rnd)
        out = [st.ext() for _ in range(count)]
        st.finish()
        return out

    def ood(self):
        st = Transcript.Stream(self, OOD_POINT, 0)
        while True:
            z = st.ext()
            if z[1] != 0 or z[2] != 0 or z[3] != 0:
                break
        st.finish()
        return z

    def indices(self, n, count):
        st = Transcript.Stream(self, QUERY_POSITIONS, 0)
        out = [st.index(n) for _ in range(count)]
        st.finish()
        return out

    def work(self, bits, nonce):
        return H(b"\x05", self.s, u8(bits), u64(nonce))

    @staticmethod
    def leading_zero_bits(h):
        n = 0
        for byte in h:
            if byte == 0:
                n += 8
                continue
            n += 8 - byte.bit_length()
            break
        return n

    def grind(self, bits):
        nonce = 0
        while self.leading_zero_bits(self.work(bits, nonce)) < bits:
            nonce += 1
        self.absorb(GRINDING, 0, u64(nonce))
        return nonce


def ext_bytes(e):
    return b"".join(u64(c) for c in e)


def fixed_bytes(tag, n):
    out = b""
    i = 0
    while len(out) < n:
        out += H(tag, u32(i))
        i += 1
    return out[:n]


def fixed_exts(tag, n):
    out = []
    i = 0
    while len(out) < n:
        h = H(tag, u32(i))
        i += 1
        limbs = tuple(int.from_bytes(h[8 * k:8 * k + 8], "little") for k in range(4))
        if all(l < P for l in limbs):
            out.append(limbs)
    return out


# The run the Rust test replays. Parameters are small but exercise every step.
PARAMS = dict(commitment_bytes=64, num_composition_coeffs=3, num_ood_evals=4, num_deep_coeffs=5,
              num_fri_layers=3, fri_final_poly_len=2, grinding_bits=16, num_queries=8,
              lde_domain_size=1 << 15)


def full_run(digest, grinding_bits=None):
    pr = dict(PARAMS)
    if grinding_bits is not None:
        pr["grinding_bits"] = grinding_bits
    t = Transcript(digest)
    out = {}
    t.absorb(TRACE_COMMIT, 0, fixed_bytes(b"trace", pr["commitment_bytes"]))
    out["comp"] = t.exts(COMPOSITION_COEFFS, 0, pr["num_composition_coeffs"])
    t.absorb(QUOTIENT_COMMIT, 0, fixed_bytes(b"quotient", pr["commitment_bytes"]))
    out["z"] = t.ood()
    t.absorb(OOD_EVALS, 0, b"".join(ext_bytes(e) for e in fixed_exts(b"ood", pr["num_ood_evals"])))
    out["deep"] = t.exts(DEEP_COEFFS, 0, pr["num_deep_coeffs"])
    out["fold"] = []
    for i in range(pr["num_fri_layers"]):
        t.absorb(FRI_LAYER_COMMIT, i, fixed_bytes(b"fri" + u32(i), pr["commitment_bytes"]))
        out["fold"].append(t.exts(FRI_FOLD, i, 1)[0])
    t.absorb(FRI_FINAL_POLY, 0, b"".join(ext_bytes(e) for e in fixed_exts(b"final", pr["fri_final_poly_len"])))
    out["nonce"] = t.grind(pr["grinding_bits"])
    out["queries"] = t.indices(pr["lde_domain_size"], pr["num_queries"])
    out["final_state"] = t.s
    return out


def main():
    path = sys.argv[1]
    dep = bytes(range(32))
    sub_a = bytes([0xA1] * 32)
    sub_b = bytes([0xB2] * 32)
    salt = bytes([0x5A] * 32)
    pis = [0, 1, P - 1, 0x0123456789ABCDEF, 2**32]
    d_a = statement_digest(2, 7, 1, dep, sub_a, salt, pis)
    d_b = statement_digest(2, 7, 1, dep, sub_b, salt, pis)
    d_empty = statement_digest(2, 7, 1, dep, sub_a, salt, [])
    print("digest(sub A) =", d_a.hex())
    print("digest(sub B) =", d_b.hex())
    print("digest(no pi) =", d_empty.hex())
    ra = full_run(d_a)
    rb = full_run(d_b)
    # The deployed grinding (GRINDING_BITS_V2 = 20, lane ext4 2026-11-03), once.
    ra20 = full_run(d_a, 20)
    for k in ("comp", "z", "deep", "fold", "nonce", "queries"):
        print(f"A.{k} =", ra[k])
    print("A.final_state =", ra["final_state"].hex())
    print("B.nonce =", rb["nonce"], "B.queries =", rb["queries"])
    print("A20.nonce =", ra20["nonce"], "A20.queries =", ra20["queries"], "A20.final_state =", ra20["final_state"].hex())

    def lit3(t):
        return "[" + ", ".join(f"0x{c:016x}" for c in t) + "]"

    def run_rs(name, r):
        s = f"pub const {name}: PyRun = PyRun {{\n"
        s += "    comp: &[" + ", ".join(lit3(e) for e in r["comp"]) + "],\n"
        s += f"    z: {lit3(r['z'])},\n"
        s += "    deep: &[" + ", ".join(lit3(e) for e in r["deep"]) + "],\n"
        s += "    fold: &[" + ", ".join(lit3(e) for e in r["fold"]) + "],\n"
        s += f"    nonce: {r['nonce']},\n"
        s += "    queries: &[" + ", ".join(str(q) for q in r["queries"]) + "],\n"
        s += f"    final_state: \"{r['final_state'].hex()}\",\n"
        s += "};\n"
        return s

    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("// @generated by v2/transcript/reference/transcript_ref.py from SPEC.md. Do not edit.\n\n")
        fh.write("pub struct PyRun {\n    pub comp: &'static [[u64; 4]],\n    pub z: [u64; 4],\n"
                 "    pub deep: &'static [[u64; 4]],\n    pub fold: &'static [[u64; 4]],\n    pub nonce: u64,\n"
                 "    pub queries: &'static [u64],\n    pub final_state: &'static str,\n}\n\n")
        fh.write(f"pub const PY_PIS: [u64; {len(pis)}] = [" + ", ".join(f"0x{v:016x}" for v in pis) + "];\n")
        fh.write(f"pub const PY_DIGEST_A: &str = \"{d_a.hex()}\";\n")
        fh.write(f"pub const PY_DIGEST_B: &str = \"{d_b.hex()}\";\n")
        fh.write(f"pub const PY_DIGEST_EMPTY: &str = \"{d_empty.hex()}\";\n\n")
        fh.write(run_rs("PY_RUN_A", ra))
        fh.write(run_rs("PY_RUN_B", rb))
        fh.write(run_rs("PY_RUN_A20", ra20))
    print("wrote", path)


if __name__ == "__main__":
    main()
