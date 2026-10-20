import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * styx-web is apps/web and four packages extracted from IsSlashy/Protocol-01.
 * Some tests read files only the monorepo holds (the Rust programs and prover,
 * docs/, the leak ledger, the licence history). Here they are left out or
 * skipped; carried back into Protocol-01, the marker exists and they all run.
 *
 * The marker is the prover's spend AIR, which c7PathDepth reads: it is in the
 * monorepo and was never part of the extraction.
 */
const REPO = path.resolve(__dirname, '../../..');

export const IN_MONOREPO = existsSync(path.join(REPO, 'stark/src/air/spend.rs'));

/** Whole files whose every test, or whose module scope, reads a monorepo-only file. */
export const MONOREPO_ONLY_FILES = [
  '__tests__/lib/c7PathDepth.test.ts', // stark/src/air/spend.rs
  '__tests__/lib/closeV1L5DocsPdf.test.ts', // docs/protocol-01-design-document.pdf
  '__tests__/lib/ledgerRowsNameTests.test.ts', // docs/LEAK-LEDGER.md
  '__tests__/lib/pitch-deck-claims.test.ts', // docs/PROTOCOL_01_PITCH_DECK.html
  '__tests__/lib/readmeRetailerPayoutClaim.test.ts', // programs/zk_shielded/.../subscribe_private_stark_v4.rs
];
