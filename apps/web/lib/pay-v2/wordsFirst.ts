/**
 * Audit 2026-12-04 W-7, founder decision 2026-12-07: no deposit before the 24 words are written down.
 *
 * In the plug-and-play balance the only copy of the 24 words is this browser's storage. A browser can drop that
 * storage with no attacker (a site not visited for days, "clear site data", a full disk, a new phone), and the wallet
 * signature only opens the stored copy, it cannot rebuild it. A deposit made before the words are noted can then be
 * lost for good. So a deposit is refused until the user has seen the words and ticked that they are written down
 * (PrivateBalance.markWordsNoted). It is asked once per balance; a balance restored from its words is noted already.
 *
 * The rule lives here and is applied in the adapter's deposit paths, so no screen can deposit around it; the deposit
 * screen reads `needsWordsFirst` to show the words instead of failing.
 */
export const WORDS_FIRST_CODE = "words-first";

/** what the rule reads of a private balance (pool-core easy.ts PrivateBalance) */
export interface WordsState {
  cannotOpen?: boolean;
  backup(): { wordsNoted: boolean };
}

/**
 * Whether a deposit must wait for the words. No private balance view (a balance set up the earlier way, whose words
 * were shown and typed back at its creation): false. A balance that cannot be read: true, nothing is deposited into
 * a balance this device cannot say is backed up.
 */
export function needsWordsFirst(pb: WordsState | null | undefined): boolean {
  if (!pb) return false;
  if (pb.cannotOpen) return true;
  try {
    return pb.backup().wordsNoted !== true;
  } catch {
    return true;
  }
}

/** Throws the refusal the screens show as their own line (errors.ts "words-first") when the words are not noted. */
export function assertWordsFirst(pb: WordsState | null | undefined): void {
  if (needsWordsFirst(pb)) throw Object.assign(new Error("the 24 words are not written down: no deposit yet"), { code: WORDS_FIRST_CODE });
}

export type PersistAnswer = "granted" | "refused" | "unsupported";

/**
 * Ask the browser to keep this site's storage (the Storage API's persist()). Chrome and Safari answer with no prompt;
 * Firefox asks the user. "refused" means the browser may still drop the storage under pressure: the words are then
 * the only way back, which the deposit rule above already requires.
 */
export interface StorageNav { storage?: { persist?: () => Promise<boolean>; persisted?: () => Promise<boolean> } }
export async function askPersistentStorage(nav: StorageNav | undefined = (globalThis as unknown as { navigator?: StorageNav }).navigator): Promise<PersistAnswer> {
  const s = nav?.storage;
  if (!s || typeof s.persist !== "function") return "unsupported";
  try {
    if (typeof s.persisted === "function" && (await s.persisted())) return "granted";
    return (await s.persist()) ? "granted" : "refused";
  } catch {
    return "refused";
  }
}
