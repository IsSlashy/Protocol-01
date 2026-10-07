/**
 * WP10d, founder point 54: no test or bench script may move funds from an exit wallet, a claim key or a payee back
 * to a sender's wallet, the bench or any of our keys. Forensics pass 1 found exactly that: our own sweep
 * J5nBwFMS... (an exit wallet) -> the bench 5ZyYaB... (the depositing wallet), tx 8Ctvb51V..., 2026-10-05, which
 * joined the exit to its deposit on chain.
 *
 * Devnet funds left in an exit wallet, a claim key or a payee stay there: they are test funds, and recovering them
 * would create the link this rule exists to avoid. The bench is refilled from the PoW faucet key or by the founder.
 */

/** Our devnet keys that fund, deposit, relay or crank (public addresses only). */
export const OUR_KEYS: ReadonlySet<string> = new Set([
  '5ZyYaB8r29K1Mjm8nuEYy7AkNQREwyAsHpb8HSHLcoS9', // bench (deposit wallet of the WP10 runs)
  '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU', // upgrade authority and payer
  '3VK2JLqS8SNJuohqRbrPngmtvDvtKjHM7K15YvpW6C8c', // v2 pool authority
  '8KDWruH9PsFA7TW9CifsxFcZfxKqS6dRvh7UGxtcSfJ', // relayer test key (WP10)
  'BKUXbR9cwNearaMFmdGimgKv56XuSMMM2hfiYREpcbpr', // local worker relayer key (WP10b, WP10c)
  'G2zooj1BhLwJXzReA3F5BNq6D5CyKsuXd4EDncbFYECK', // Railway worker relayer key
  'FXvkdV6DBfGMSwdKLX7uVh6PKLehZjLgcYquHjnMN57Z', // crank
  'C2Ht8FakbPXocmijXko61Tjzvz8rfvucvcGd5qN8BRY9', // PoW faucet miner (larper)
  '9MXYTFcskcyU5G7WGvhBwaNA5jeyg9aM95qjZPNLnLYb', // treasury
  'AMmsaEf3W3PSh3fUMsrioUhD9Sg7LSZZUPVrLacxFxf8', // forensic sender s1
  'EksLT4A7tcLafdTfzESEX3NL9aDEDRJfSjMFDQinbxVa', // forensic sender s2
  '5uUg33GgxrvQ2eh9cANbVBgPHERSZ56TuPwAmyVGx83u', // forensic sender s3
]);

export class SweepBackError extends Error {
  constructor(to: string, what: string) {
    super(`refused (WP10d point 54): ${what} would send funds to ${to}, one of our or a sender's keys; leave devnet funds where they are`);
    this.name = 'SweepBackError';
  }
}

/**
 * Throw before any transfer, exit or sweep whose destination is one of our keys or one of the given sender wallets.
 * `senders` adds the deposit wallets (and their funders) of the run at hand.
 */
export function assertNoSweepBack(to: string, what: string, senders: Iterable<string> = []): void {
  const extra = new Set(senders);
  if (OUR_KEYS.has(to) || extra.has(to)) throw new SweepBackError(to, what);
}
