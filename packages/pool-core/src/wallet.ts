/** The wallet facade (COORD wp9core-api.md). */
export * from './wallet/types';
export { createStyxWallet, GuardHoldError, type StyxWallet, type SubsSyncBatch } from './wallet/core';
export { scanEvents, noteFromEntry } from './wallet/scan';
