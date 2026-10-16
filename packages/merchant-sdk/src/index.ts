/**
 * @protocol-01/merchant-sdk
 *
 * Server-side helpers for merchants integrating with Protocol 01.
 *
 *   1. **Register a service** — write a `ServiceRegistry` PDA so every
 *      Protocol 01 client picks the service up in their subscription UI.
 *
 *   2. **Detect one-shot unshield payments** — parse a Solana signature
 *      and confirm it transferred the expected amount to the retailer
 *      wallet with a matching invoice memo (`p01:<slug>:...`).
 *
 *   3. **Check a subscription** — read the ONE `SubscriptionVault` a request is
 *      about (`hasActiveVaultAccessForVault` / `verifyLicenseAgainstVault`) and
 *      decide whether to serve it. `listVaultsForRetailer` still returns the
 *      whole book for reconciliation, on a schedule rather than per request.
 *
 * Design goals:
 *   - Framework-agnostic. Works in Node.js, Next.js routes, Cloudflare
 *     Workers, Deno. No wallet adapter dependency; callers bring their
 *     own `Keypair` or `signTransaction` callback.
 *   - No network side effects at import time. Everything is explicit.
 *   - The lower-level registry helpers live in `./service-registry` (moved
 *     here from specter-sdk on 2026-10-16) and are re-exported for ergonomics.
 */

export * from './config';
export * from './registration';
export * from './payments';
export * from './vaults';
export * from './access-token';
export * from './license';
export * from './claim';
// The send path for the revenue leg. Separate module so `vaults.ts -> claim.ts`
// stays the only edge between those two and nothing becomes a cycle.
export * from './claim-send';
export * from './service-scope';
// License keys: verify only what you sold, store nothing. Locates the vault
// from the key alone, refuses anything the registry facts do not vouch for,
// and mints a session whose subject is a pseudonym of the vault, not the key.
export * from './merchant-license';

// Re-export the lower-level registry helpers so merchants only need one dep.
//
// The registry module lived in specter-sdk until 2026-10-16, when that package
// was retired; it moved here unchanged (src/service-registry), with its program
// ids in src/service-registry/constants.ts. It imports only deps this package
// already declares (web3.js, bs58), so the bundle and its d.ts stay
// self-contained.
export {
  buildRegisterServiceIx,
  buildUpdateServiceIx,
  buildDeregisterServiceIx,
  buildBumpSubscriberCountIx,
  buildAttestServiceIx,
  decodeServiceRegistryAccount,
  fetchService,
  fetchServiceByPda,
  fetchAllServices,
  getServicePDA,
  PROTOCOL_VERIFIED_AUTHORITY,
  REGISTRY_PROGRAM_ID,
  SERVICE_REGISTRY_DISCRIMINATOR,
  SERVICE_REGISTRY_MAX_SIZE,
  type ServiceEntry,
  type ServiceRegistryAccount,
  type RegisterServiceArgs,
  type UpdateServiceArgs,
  type FetchServicesOptions,
} from './service-registry/index';
