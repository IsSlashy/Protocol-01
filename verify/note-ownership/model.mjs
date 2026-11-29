import { createHash, randomInt } from 'node:crypto';

export const SOL = 1_000_000_000n;
const denominations = new Set([1, 2, 3, 4, ...Array.from({ length: 20 }, (_, i) => 5 * (i + 1))].map(n => BigInt(n) * SOL));

function commitment(domain, secret) {
  if (!(secret instanceof Uint8Array) || secret.length !== 32) throw new Error('invalid test secret');
  return createHash('sha256').update(domain).update(secret).digest('hex');
}

export const accountId = secret => commitment('styx-reference/funding/v1', secret);
export const ownerId = secret => commitment('styx-reference/spending/v1', secret);

function checkId(id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new Error('invalid commitment');
}

// A single synchronous reference ledger. Secrets are checked inside this process.
// Its public method arguments and internal representation are unsuitable for network use.
export class ReferencePool {
  #accounts = new Map();
  #lots = new Map();
  #vault = 0n;
  #events = [];

  constructor(genesis = []) {
    for (const [id, balance] of genesis) {
      checkId(id);
      if (typeof balance !== 'bigint' || balance < 0n || this.#accounts.has(id)) throw new Error('invalid genesis');
      this.#accounts.set(id, { balance, nonce: 0n });
    }
  }

  account(id) {
    checkId(id);
    return { ...(this.#accounts.get(id) ?? { balance: 0n, nonce: 0n }) };
  }

  lot(id) {
    const lot = this.#lots.get(id);
    if (!lot) throw new Error('unknown lot');
    return { ...lot };
  }

  // Deliberately observable in this research model, to measure what a stable ID exposes.
  events() {
    return this.#events.map(event => ({ ...event }));
  }

  totals() {
    let stock = 0n;
    let held = 0n;
    for (const lot of this.#lots.values()) {
      if (lot.state === 'stock') stock += lot.face;
      if (lot.state === 'held') held += lot.face;
    }
    return { vault: this.#vault, stock, held };
  }

  #fundingAccount(id, nonce, face) {
    const account = this.#accounts.get(id);
    if (!denominations.has(face)) throw new Error('invalid denomination');
    if (!account || account.nonce !== nonce) throw new Error('invalid funding authorization');
    if (account.balance < face) throw new Error('insufficient balance');
    return account;
  }

  #fundStock(account, face) {
    const id = this.#lots.size + 1;
    const lot = { id, face, version: 0n, state: 'stock', owner: null };
    this.#lots.set(id, lot);
    this.#vault += face;
    account.balance -= face;
    account.nonce++;
    return id;
  }

  // Voluntary, irrevocable contribution of collateral. Creates no operator spending right.
  seedStock({ secret, nonce, face }) {
    const account = this.#fundingAccount(accountId(secret), nonce, face);
    return this.#fundStock(account, face);
  }

  shield({ secret, nonce, face }, newOwner) {
    const payer = accountId(secret);
    const account = this.#fundingAccount(payer, nonce, face);
    checkId(newOwner);
    const candidates = [];
    for (const lot of this.#lots.values()) {
      if (lot.state === 'stock' && lot.face === face) candidates.push(lot);
    }
    if (candidates.length === 0) throw new Error('no older stock of this denomination');
    const older = candidates[randomInt(candidates.length)];
    // Both state changes happen together after all preconditions have passed.
    this.#fundStock(account, face);
    older.state = 'held';
    older.owner = newOwner;
    older.version++;
    this.#events.push({ action: 'shield', id: older.id, payer });
    return { id: older.id, version: older.version };
  }

  #held({ id, version, secret }) {
    const lot = this.#lots.get(id);
    if (!lot || lot.state !== 'held' || lot.version !== version) throw new Error('inactive or stale lot');
    if (ownerId(secret) !== lot.owner) throw new Error('invalid spending authorization');
    return lot;
  }

  transfer(order, newOwner) {
    const lot = this.#held(order);
    checkId(newOwner);
    if (newOwner === lot.owner) throw new Error('owner unchanged');
    lot.owner = newOwner;
    lot.version++;
    this.#events.push({ action: 'transfer', id: lot.id });
    return { id: lot.id, version: lot.version };
  }

  offerToStock(order) {
    const lot = this.#held(order);
    lot.owner = null;
    lot.state = 'stock';
    lot.version++;
    this.#events.push({ action: 'offer', id: lot.id });
  }

  withdraw(order, destination) {
    const lot = this.#held(order);
    const account = this.account(destination);
    lot.owner = null;
    lot.state = 'withdrawn';
    lot.version++;
    this.#vault -= lot.face;
    this.#accounts.set(destination, { ...account, balance: account.balance + lot.face });
    this.#events.push({ action: 'withdraw', id: lot.id, destination });
    return lot.face;
  }
}
