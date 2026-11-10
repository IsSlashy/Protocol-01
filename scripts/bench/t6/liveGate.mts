/**
 * T6 (frontier run 2026-11-03, lane t6): the gate every live measurement of scripts/bench/t6 passes first.
 *
 * A live measurement contacts devnet, the site, the worker, an RPC provider or Tor. Nothing here may do that unless
 * the founder asked for it on the day, so the default is a DRY RUN that prints the plan and contacts nothing, and
 * going live needs BOTH:
 *   - the flag --live on the command line, and
 *   - the environment variable STYX_T6_FOUNDER_GO set to the phrase OF THE DAY, goPhrase(): the fixed words followed
 *     by the local date (set by the founder, never by a script or an agent).
 * --live without the phrase is refused (exit 3), so a stray flag never reaches the network. The date in the phrase
 * (review repair 2026-11-10) makes a go given on one day worthless the next: a phrase left in a shell profile or a
 * scheduled task does not approve a later run.
 *
 * What this gate is NOT: a secret. The phrase can be computed by anyone who reads this file. It stops an accident
 * (a stray flag, a copied command, an old environment), not a deliberate run.
 */
export const GO_ENV = 'STYX_T6_FOUNDER_GO';
export const GO_WORDS = 'founder-approves-live-t6';

/** the phrase that approves a live run on the local day of `day`: GO_WORDS-YYYY-MM-DD */
export function goPhrase(day: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${GO_WORDS}-${day.getFullYear()}-${p(day.getMonth() + 1)}-${p(day.getDate())}`;
}

export type Gate = { live: false } | { live: true } | { refused: string };

export function gate(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, day: Date = new Date()): Gate {
  const wantsLive = argv.includes('--live');
  if (!wantsLive) return { live: false };
  if (argv.includes('--dry-run')) return { refused: '--live and --dry-run together: pick one' };
  if (env[GO_ENV] !== goPhrase(day)) return { refused: `--live needs ${GO_ENV} set to the founder's phrase of the day; nothing was contacted` };
  return { live: true };
}

/** Runs the gate for a script's main: prints the refusal and exits 3, or returns whether the run is live. */
export function gateOrExit(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, log: (s: string) => void = console.error): boolean {
  const g = gate(argv, env);
  if ('refused' in g) {
    log(`refused: ${g.refused}`);
    process.exit(3);
  }
  return g.live;
}
