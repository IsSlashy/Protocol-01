// The v1 stealth core pay-core runs on: key derivation, the hybrid X25519 + ML-KEM-768 handshake, meta-address
// encoding and the on-chain registry lookup. Moved here unchanged from packages/specter-sdk/src (0.5.0) on 2026-10-16,
// when specter-sdk was retired; this barrel replaces the `@protocol-01/specter-sdk/core` entry and names only what
// pay-core imports. Private to pay-core.

export {
  // key derivation
  deriveKeypair,
} from './wallet/create';
export {
  ed25519PublicKeyToX25519,
  ed25519SecretKeyToX25519,
  kemGenerateKeypair,
  deriveKemSeed,
  kemEncapsulate,
  kemDecapsulate,
  deriveSharedSecret,
  deriveHybridSharedSecret,
  deriveStealthSeed,
  computeViewTag,
  toHex,
} from './utils/crypto';
export { encodeStealthMetaAddress, decodeStealthMetaAddress } from './utils/helpers';
export { parseStealthMetaAddress } from './stealth/generate';
// registry lookup
export { lookupMetaAddress, getRegistryPDA, entryToMetaAddress } from './registry';
// program ids
export { REGISTRY_PROGRAM_ID, STEALTH_DERIVATION } from './constants';
export type { Cluster, StealthMetaAddress } from './types';
