/**
 * S1/N1 (2026-11-30): the configuration authority a client accepts on each known deployment. The program lets only
 * its upgrade authority open era 0 (value_pool/ix.rs init_era); this table is the client's side of the same rule: a
 * pool whose config names any other authority (C_AUTH, bytes 16 to 48) is refused before the wallet reads its
 * profile. Browser-safe. Copied into the envelope runtime from the program lane (5f984985 on save/2026-11-30/v1-program,
 * packages/pool-core/src/chain/poolAuthority.ts) on 2026-11-30; the classic runtime does not use it.
 *
 * Fails closed: a config address that is not listed, or a network whose authority is not set yet (mainnet, until
 * the founder names it), has no expected authority, and every read of its profile throws. An authority handover
 * (vp_transfer_config_authority) or a new era needs a new entry here before clients accept the pool again.
 */
import { PublicKey } from '@solana/web3.js';

export type PoolNetwork = 'devnet' | 'mainnet';

/** era 0's config account and the authority it must carry, per network; null = not set (refused). */
export const POOL_AUTHORITIES: Readonly<Record<PoolNetwork, { readonly config: string; readonly authority: string } | null>> = {
  // the isolated devnet envelope instance (zk_shielded 5oHDafYp..., era 0). Loader and era 0 authority as read by
  // the trial at slots 527470896 and 527471113 (docs/PREPARATION-MAINNET-ENVELOPPES.md, 2026-11-29).
  devnet: { config: '2yA5BvjDvAotYxG2MtbhNW19GwgktGyBLBztHpyCtux5', authority: 'DjyviMito5tZXqeV66JwioBm8SdHjqdabhCyLcLQuk2d' },
  // not chosen yet: every mainnet pool is refused until this entry is set
  mainnet: null,
};

/** C_AUTH: the config authority's key, bytes 16 to 48 of the config account. */
export const C_AUTH = 16;

export class PoolAuthorityError extends Error {
  readonly code = 'pool-authority';
  constructor(message: string) {
    super(message);
    this.name = 'PoolAuthorityError';
  }
}

/** The authority the table expects for this config account, or null when none is set (the check then refuses). */
export function expectedPoolAuthority(config: PublicKey): PublicKey | null {
  for (const entry of Object.values(POOL_AUTHORITIES)) {
    if (entry && entry.config === config.toBase58()) return new PublicKey(entry.authority);
  }
  return null;
}

/** The authority a config account names (C_AUTH). */
export function configAuthority(cfg: Uint8Array): PublicKey {
  if (cfg.length < C_AUTH + 32) throw new PoolAuthorityError('Pool configuration too short to name its authority');
  return new PublicKey(cfg.subarray(C_AUTH, C_AUTH + 32));
}

/**
 * Throws unless the config account names the expected authority. `expected` defaults to the table's entry for
 * `config`; null (no entry, or a network not set) always throws.
 */
export function assertPoolAuthority(config: PublicKey, cfg: Uint8Array, expected: PublicKey | null = expectedPoolAuthority(config)): void {
  if (!expected) throw new PoolAuthorityError(`No expected authority for pool ${config.toBase58()}`);
  if (!configAuthority(cfg).equals(expected)) throw new PoolAuthorityError(`Pool ${config.toBase58()} is not under the expected authority`);
}
