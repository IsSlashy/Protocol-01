import { PublicKey } from '@solana/web3.js';

// The registry program ids, moved here from packages/specter-sdk/src/constants.ts on 2026-10-16, when specter-sdk
// was retired: this folder (the v1 service registry) was the only part of it merchant-sdk still used.

type Cluster = 'mainnet-beta' | 'testnet' | 'devnet' | 'localnet';

export const REGISTRY_PROGRAM_IDS: Record<Cluster, PublicKey> = {
  'mainnet-beta': PublicKey.default,
  'testnet': PublicKey.default,
  'devnet': new PublicKey('QaQwpvBi1EQpevNE21D2oNBHFsLtoLwa7aXH26zRhQB'),
  'localnet': new PublicKey('QaQwpvBi1EQpevNE21D2oNBHFsLtoLwa7aXH26zRhQB'),
};

/** Registry program ID (devnet). Convenience alias for REGISTRY_PROGRAM_IDS.devnet. */
export const REGISTRY_PROGRAM_ID = new PublicKey('QaQwpvBi1EQpevNE21D2oNBHFsLtoLwa7aXH26zRhQB');
