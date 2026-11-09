/**
 * T6 (frontier run 2026-11-03, lane t6): the gate every live measurement of scripts/bench/t6 passes first.
 *
 * A live measurement contacts devnet, the site, the worker, an RPC provider or Tor. Nothing here may do that unless
 * the founder asked for it on the day, so the default is a DRY RUN that prints the plan and contacts nothing, and
 * going live needs BOTH:
 *   - the flag --live on the command line, and
 *   - the environment variable STYX_T6_FOUNDER_GO set to the exact phrase GO_PHRASE (set by the founder, never by a
 *     script or an agent).
 * --live without the phrase is refused (exit 3), so a stray flag never reaches the network.
 */
export const GO_ENV = 'STYX_T6_FOUNDER_GO';
export const GO_PHRASE = 'founder-approves-live-t6';

export type Gate = { live: false } | { live: true } | { refused: string };

export function gate(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): Gate {
  const wantsLive = argv.includes('--live');
  if (!wantsLive) return { live: false };
  if (argv.includes('--dry-run')) return { refused: '--live and --dry-run together: pick one' };
  if (env[GO_ENV] !== GO_PHRASE) return { refused: `--live needs ${GO_ENV} set to the founder's phrase; nothing was contacted` };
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
