//! Compute units for verifying a Styx WOTS signature, and an LMS signature (RFC 8554), on Solana
//! (LiteSVM 0.7.1). Build the program first: `cargo build-sbf`, then
//! `PQ_WOTS_SO=<path to .so> cargo test --release -- --nocapture`.

use hbs_lms::signature::{SignerMut, Verifier};
use hbs_lms::{keygen, HssParameter, LmotsAlgorithm, LmsAlgorithm, Seed, Sha256_256};
use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_keypair::Keypair;
use solana_program::instruction::{AccountMeta, Instruction};
use solana_program::pubkey::Pubkey;
use solana_signer::Signer;
use solana_transaction::Transaction;
use spout_pq_wots::{
    chain_steps, lmots_coefs, CHAINS, D_INTR, D_LEAF, D_MESG, D_PBLC, LMS_PATH_OFFSET, MAX_STEP, N, SIG_LEN, TAG_LMS,
    TAG_STYX_WOTS,
};

fn sha(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

fn iterate(mut x: [u8; 32], n: u8) -> [u8; 32] {
    for _ in 0..n {
        x = sha(&[&x]);
    }
    x
}

/// specter-sdk `generateWotsKeypair`: chain secret i = sha256(seed || u32 LE i), public = 15 steps on.
struct Wots {
    secrets: Vec<[u8; 32]>,
    pk_hash: [u8; 32],
}

impl Wots {
    fn new(seed: &[u8; 32]) -> Self {
        let secrets: Vec<[u8; 32]> = (0..CHAINS as u32).map(|i| sha(&[seed, &i.to_le_bytes()])).collect();
        let pk: Vec<u8> = secrets.iter().flat_map(|s| iterate(*s, MAX_STEP)).collect();
        Wots { secrets, pk_hash: sha(&[&pk]) }
    }
    /// specter-sdk `wotsSign`: chain i moves 15 - step_i from its secret.
    fn sign(&self, msg: &[u8; 32]) -> Vec<u8> {
        let steps = chain_steps(msg);
        (0..CHAINS).flat_map(|i| iterate(self.secrets[i], MAX_STEP - steps[i])).collect()
    }
}

/// A path of `height` siblings and the root it leads to from `leaf` at `index`. The siblings
/// are arbitrary: the verifier only checks that the path reaches the root, so the cost is the
/// same as for a real tree of 2^height keys.
fn path_and_root(leaf: [u8; 32], index: u32, height: usize) -> (Vec<u8>, [u8; 32]) {
    let mut node = leaf;
    let mut path = Vec::with_capacity(height * N);
    let mut i = index;
    for level in 0..height {
        let sibling = sha(&[b"sibling", &(level as u32).to_le_bytes()]);
        path.extend_from_slice(&sibling);
        node = if i & 1 == 0 { sha(&[&node, &sibling]) } else { sha(&[&sibling, &node]) };
        i >>= 1;
    }
    (path, node)
}

struct Rig {
    svm: LiteSVM,
    program: Pubkey,
    payer: Keypair,
}

impl Rig {
    fn new() -> Self {
        let so = std::env::var("PQ_WOTS_SO").expect("set PQ_WOTS_SO to the built .so");
        let mut svm = LiteSVM::new();
        let program = Pubkey::new_unique();
        svm.add_program(program, &std::fs::read(so).unwrap()).unwrap();
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();
        Rig { svm, program, payer }
    }

    /// A Styx WOTS verification; Ok(compute units) or Err(the failure).
    fn verify(&mut self, buffer_data: Vec<u8>, msg: &[u8; 32], root: &[u8; 32], index: u32, height: u8) -> Result<u64, String> {
        let mut data = Vec::with_capacity(70);
        data.push(TAG_STYX_WOTS);
        data.extend_from_slice(msg);
        data.extend_from_slice(root);
        data.extend_from_slice(&index.to_le_bytes());
        data.push(height);
        self.run(data, buffer_data)
    }

    /// Writes the buffer account, sends one instruction; Ok(compute units) or Err(the failure).
    fn run(&mut self, data: Vec<u8>, buffer_data: Vec<u8>) -> Result<u64, String> {
        let buffer = Pubkey::new_unique();
        self.svm
            .set_account(buffer, Account { lamports: 1_000_000_000, data: buffer_data, owner: self.program, executable: false, rent_epoch: 0 })
            .unwrap();
        let ixs = [
            ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
            Instruction { program_id: self.program, accounts: vec![AccountMeta::new_readonly(buffer, false)], data },
        ];
        // A fresh blockhash per run, so identical transactions are not rejected as duplicates.
        self.svm.expire_blockhash();
        let tx = Transaction::new_signed_with_payer(&ixs, Some(&self.payer.pubkey()), &[&self.payer], self.svm.latest_blockhash());
        match self.svm.send_transaction(tx) {
            Ok(meta) => Ok(meta.compute_units_consumed),
            Err(e) => Err(format!("{:?}", e.err)),
        }
    }
}

#[test]
fn matches_the_styx_sdk_vector() {
    // node: generateWotsKeypair(32 x 0x07), wotsSign(32 x 0x5a), from packages/specter-sdk/dist (Styx 525f7057).
    let w = Wots::new(&[7u8; 32]);
    let sig = w.sign(&[0x5a; 32]);
    let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    assert_eq!(hex(&w.pk_hash), "c3f1edcec2a055faaecac269bb90a23175c307d81bdc68430403b9b8eb530ed9");
    assert_eq!(hex(&sha(&[&sig])), "822aab11614fc425aecfd607fd64b98116d8a7c2e2aa9b57ad776662ccfb899d");
}

#[test]
fn compute_units_on_solana() {
    let mut rig = Rig::new();
    let w = Wots::new(&[9u8; 32]);

    let mut report = Vec::new();
    for &height in &[0u8, 20] {
        let index = 0x5_4321 & ((1u32 << height.max(1)) - 1);
        let (path, root) = path_and_root(w.pk_hash, index, height as usize);
        let run = |rig: &mut Rig, msg: [u8; 32]| {
            let mut buf = w.sign(&msg);
            buf.extend_from_slice(&path);
            rig.verify(buf, &msg, &root, index, height).expect("valid signature must verify")
        };

        // Worst case: every message nibble at 15 (960 chain steps, checksum 0).
        let worst = run(&mut rig, [0xff; 32]);
        // Best case: every nibble at 0, the checksum carries the steps (960 = 0x3c0: 3 + 12 + 0).
        let best = run(&mut rig, [0x00; 32]);
        // 64 digests that look random, as real quote digests would.
        let mut total = 0u64;
        let mut max = 0u64;
        for k in 0u32..64 {
            let cu = run(&mut rig, sha(&[b"quote", &k.to_le_bytes()]));
            total += cu;
            max = max.max(cu);
        }
        report.push(format!(
            "h={height:>2}: random avg {} CU, random max {max} CU, worst {worst} CU, best {best} CU, bytes {}",
            total / 64,
            SIG_LEN + height as usize * N
        ));

        // A changed message must not verify, and neither must a wrong root.
        let msg = sha(&[b"quote", b"tamper"]);
        let mut buf = w.sign(&msg);
        buf.extend_from_slice(&path);
        let mut other = msg;
        other[0] ^= 1;
        assert!(rig.verify(buf.clone(), &other, &root, index, height).is_err(), "tampered message verified");
        let mut bad_root = root;
        bad_root[31] ^= 1;
        assert!(rig.verify(buf, &msg, &bad_root, index, height).is_err(), "wrong root verified");
    }
    for line in report {
        println!("{line}");
    }
}

/// RFC 8554 algorithms 4b and 6a, off chain: the root an LMS signature leads to.
fn lms_root(id: &[u8], q: u32, height: usize, c: &[u8], y: &[u8], message: &[u8], path: &[u8]) -> [u8; 32] {
    let qb = q.to_be_bytes();
    let coefs = lmots_coefs(&sha(&[id, &qb, &D_MESG, c, message]));
    let mut z = Vec::with_capacity(SIG_LEN);
    for i in 0..CHAINS {
        let mut tmp: [u8; 32] = y[i * N..(i + 1) * N].try_into().unwrap();
        for j in coefs[i]..MAX_STEP {
            tmp = sha(&[id, &qb, &(i as u16).to_be_bytes(), &[j], &tmp]);
        }
        z.extend_from_slice(&tmp);
    }
    let kc = sha(&[id, &qb, &D_PBLC, &z]);
    let mut node = (1u32 << height) + q;
    let mut tmp = sha(&[id, &node.to_be_bytes(), &D_LEAF, &kc]);
    for level in 0..height {
        let s = &path[level * N..(level + 1) * N];
        let parent = (node / 2).to_be_bytes();
        tmp = if node % 2 == 1 { sha(&[id, &parent, &D_INTR, s, &tmp]) } else { sha(&[id, &parent, &D_INTR, &tmp, s]) };
        node /= 2;
    }
    tmp
}

/// A 176-byte message, the size of spoutVault's leveraged buy quote.
fn quote(k: u32) -> Vec<u8> {
    (0u8..6).flat_map(|p| sha(&[b"quote", &k.to_le_bytes(), &[p]])).take(176).collect()
}

#[test]
fn lms_matches_hbs_lms_and_compute_units() {
    // A real LMS key from hbs-lms 0.1.1 (Fraunhofer AISEC): LMS_SHA256_M32_H5, LMOTS_SHA256_N32_W4.
    let params = [HssParameter::<Sha256_256>::new(LmotsAlgorithm::LmotsW4, LmsAlgorithm::LmsH5)];
    let mut seed = Seed::default();
    seed.as_mut_slice().fill(3);
    let (mut signing_key, verifying_key) = keygen::<Sha256_256>(&params, &seed, None).unwrap();
    // HSS public key, L = 1: u32 L || u32 LMS type || u32 LM-OTS type || I (16) || T[1] (32).
    let pk = verifying_key.as_slice();
    assert_eq!(&pk[0..12], &[0, 0, 0, 1, 0, 0, 0, 5, 0, 0, 0, 3]);
    let id = pk[12..28].to_vec();
    let root: [u8; 32] = pk[28..60].try_into().unwrap();

    let mut rig = Rig::new();
    let lms_data = |id: &[u8], root: &[u8], message: &[u8]| {
        let mut d = vec![TAG_LMS];
        d.extend_from_slice(id);
        d.extend_from_slice(root);
        d.extend_from_slice(message);
        d
    };

    let (mut total, mut max, mut kept) = (0u64, 0u64, None);
    for k in 0u32..32 {
        let message = quote(k);
        let signature = signing_key.try_sign(&message).unwrap();
        verifying_key.verify(&message, &signature).unwrap();
        // HSS signature, L = 1: u32 Nspk (0) || the LMS signature.
        let bytes = signature.as_ref();
        assert_eq!(&bytes[0..4], &[0, 0, 0, 0]);
        let lms_sig = bytes[4..].to_vec();
        assert_eq!(lms_sig.len(), LMS_PATH_OFFSET + 5 * N);

        // The off-chain port reaches the same root as hbs-lms.
        let q = u32::from_be_bytes(lms_sig[0..4].try_into().unwrap());
        let (c, y, path) = (&lms_sig[8..40], &lms_sig[40..40 + SIG_LEN], &lms_sig[LMS_PATH_OFFSET..]);
        assert_eq!(lms_root(&id, q, 5, c, y, &message, path), root, "port disagrees with hbs-lms at q={q}");

        let cu = rig.run(lms_data(&id, &root, &message), lms_sig.clone()).expect("hbs-lms signature must verify on chain");
        total += cu;
        max = max.max(cu);
        if k == 7 {
            kept = Some((message, lms_sig));
        }
    }
    let (message, lms_sig) = kept.unwrap();

    // Rejections: a changed quote, a wrong root, a flipped signature byte.
    let mut other = message.clone();
    other[100] ^= 1;
    assert!(rig.run(lms_data(&id, &root, &other), lms_sig.clone()).is_err(), "changed quote verified");
    let mut bad_root = root;
    bad_root[0] ^= 1;
    assert!(rig.run(lms_data(&id, &bad_root, &message), lms_sig.clone()).is_err(), "wrong root verified");
    let mut flipped = lms_sig.clone();
    flipped[500] ^= 1;
    assert!(rig.run(lms_data(&id, &root, &message), flipped).is_err(), "flipped signature verified");

    // Height 20 (a million quotes): same one-time signature, a 20-node path, its own root.
    let q = u32::from_be_bytes(lms_sig[0..4].try_into().unwrap());
    let mut sig20 = lms_sig[..LMS_PATH_OFFSET].to_vec();
    sig20[LMS_PATH_OFFSET - 4..LMS_PATH_OFFSET].copy_from_slice(&8u32.to_be_bytes());
    let path20: Vec<u8> = (0u32..20).flat_map(|l| sha(&[b"sibling", &l.to_le_bytes()])).collect();
    sig20.extend_from_slice(&path20);
    let root20 = lms_root(&id, q, 20, &lms_sig[8..40], &lms_sig[40..40 + SIG_LEN], &message, &path20);
    let cu20 = rig.run(lms_data(&id, &root20, &message), sig20.clone()).expect("height 20 must verify");

    println!(
        "LMS h=5: avg {} CU, max {max} CU over 32 hbs-lms signatures, {} bytes; h=20: {cu20} CU, {} bytes",
        total / 32,
        lms_sig.len(),
        sig20.len()
    );
}
