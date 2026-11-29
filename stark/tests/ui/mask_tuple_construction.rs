// ⛔ The newtype's field is private: no caller can wrap bytes it chose itself.
// Called by its path on purpose. Imported and called by its bare name, it is
// refused just the same (E0423), but rustc 1.99 adds a note line to that error
// which 1.98 does not print, and this snapshot must read the same on both (see
// `compile_fail_ui` in tests/mask_api.rs).
use p01_stark::BaseElement;

fn main() {
    let _ = p01_stark::BlindingMask(vec![BaseElement::new(0); 4]);
}
