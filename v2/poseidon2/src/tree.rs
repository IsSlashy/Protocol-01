//! 2-to-1 compression for the depth-22 note tree, and the empty-subtree roots `ZEROS_V2`.

use crate::hash::{fixed, Digest, IV_MERKLE_NODE};

/// Tree depth (founder decision D3).
pub const DEPTH: usize = 22;

/// `node(L, R) = F(IV(MERKLE_NODE, 8, FIXED), L, R)`.
pub fn compress(left: &Digest, right: &Digest) -> Digest {
    fixed(&IV_MERKLE_NODE, left, right)
}

/// Root from a leaf, its index and the 22 siblings (bit i of `index` = 1: the current node
/// is the right child at level i). `None` if `index >= 2^22`.
pub fn root_from_path(leaf: &Digest, index: u32, siblings: &[Digest; DEPTH]) -> Option<Digest> {
    if index >> DEPTH != 0 {
        return None;
    }
    let mut cur = *leaf;
    for (i, sib) in siblings.iter().enumerate() {
        cur = if (index >> i) & 1 == 0 { compress(&cur, sib) } else { compress(sib, &cur) };
    }
    Some(cur)
}

/// Empty-subtree roots: `ZEROS_V2[0] = 0`, `ZEROS_V2[i+1] = compress(ZEROS_V2[i], ZEROS_V2[i])`.
/// Values from the independent Python reference (`reference/p2_ref.py vectors`); `tests/api.rs`
/// recomputes the chain with [`compress`] and `tests/python_vectors.rs` compares them again.
pub const ZEROS_V2: [Digest; DEPTH + 1] = [
    Digest::from_canonical([0x0000000000000000, 0x0000000000000000, 0x0000000000000000, 0x0000000000000000]), // 0
    Digest::from_canonical([0x7916043a4f9e1419, 0xbc5ceb96d9144f9e, 0xa3ec6964c2894fd9, 0x97b0c4d1cf163aef]), // 1
    Digest::from_canonical([0x47ee2255ce3b494b, 0xf57f355c9ad94a19, 0xda00784d291ac178, 0x9c2cdf307a2c904b]), // 2
    Digest::from_canonical([0xcf34c7a0de4c65c8, 0x3cec2cb42f25b100, 0xad1f24d0dd3b582e, 0xaab46b41757d990a]), // 3
    Digest::from_canonical([0xc9cd0e192fbda2ff, 0x83dbef30b60deac3, 0xa9774dc790fd021a, 0x3d8a0910557af151]), // 4
    Digest::from_canonical([0x57775fad0bcfb37d, 0xd169e4ab4d852fe7, 0xbebc40a16e201d96, 0x140b90425b7d2d53]), // 5
    Digest::from_canonical([0x24f33b1c3aa1c4da, 0xe5e229f846693d8d, 0x0b71de201c6f7216, 0x0cc8a19ad3987b39]), // 6
    Digest::from_canonical([0x0a33e2cbea822cfa, 0xe234ac7f3fcb19a5, 0x6e5c8e0c7abdd96f, 0xb9570228d4ffc231]), // 7
    Digest::from_canonical([0x5c81aa0a591a6c69, 0x70073c3e6a430159, 0xb869af4b99c32d5f, 0xe218aa8a3bfd550c]), // 8
    Digest::from_canonical([0xb435976dcacab01a, 0x738a9679aa180866, 0xb193e9c62ec9ee17, 0xecfa3fd83294be60]), // 9
    Digest::from_canonical([0x285ba2d6de7f593b, 0x3eb8e438155f8a5c, 0x2c8ae19fe1b452b5, 0x955c1d340bc4c91b]), // 10
    Digest::from_canonical([0x9465c5e371184746, 0x81d5af2e001564e3, 0xdc1b1c7f80f9aeac, 0x4606bd7567ea3ba6]), // 11
    Digest::from_canonical([0xac29adfab74ffcdd, 0x06bf5b7b89595cb2, 0xf80d079f8fc9279c, 0x40b87f58755671e9]), // 12
    Digest::from_canonical([0x89694ae777b94e61, 0xa2cc3d3f2d440c6b, 0x7bdb050ec8bd930f, 0xa7cc23b650b28518]), // 13
    Digest::from_canonical([0xac8eeedaf5151e92, 0xdeb2fcfc21b7e266, 0x7bbf0940d9b5e26d, 0xa92bad5d8cad4a93]), // 14
    Digest::from_canonical([0xef84f52ac7086009, 0x0d512282aa71736f, 0xf0996da8cf9bc20d, 0xc1bc37a8c9c58183]), // 15
    Digest::from_canonical([0x53531c5843aff988, 0xabdb4dc0c23f55a8, 0x009b16b4cd1bac78, 0x9b75aa9d7d057100]), // 16
    Digest::from_canonical([0x905520fe46cf4018, 0x04de93ebab5a7c28, 0x9f6b5fe9f37e91ae, 0xfc652945f65bfd8f]), // 17
    Digest::from_canonical([0xeb1166ab74ff7872, 0xb1d517dc052411f9, 0xdf9393542f6a0464, 0x37854caaaa77dfe2]), // 18
    Digest::from_canonical([0xc6e2dd8382db4a84, 0x6229ddb487c372c1, 0x19f918a32186a1b3, 0x49b460ffc79ff223]), // 19
    Digest::from_canonical([0x020ebb77a310a712, 0xd9fe0937491c05a3, 0x8da53b2877a0c77e, 0xe9f62424f8303b77]), // 20
    Digest::from_canonical([0xded69ad3663d86b6, 0x687b989d648e07fa, 0xefec63c591f2b463, 0x7b732acedbd29026]), // 21
    Digest::from_canonical([0xb40ca04710a53d61, 0x0496aa9c4f72ed0f, 0xc5348c60fd742d32, 0x6a3748a034f2e745]), // 22
];
