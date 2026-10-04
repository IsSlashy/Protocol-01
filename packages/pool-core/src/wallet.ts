/** The wallet facade (COORD wp9core-api.md). */
export * from './wallet/types.js';
export { createStyxWallet, GuardHoldError, type StyxWallet } from './wallet/core.js';
export { scanEvents, noteFromEntry } from './wallet/scan.js';
