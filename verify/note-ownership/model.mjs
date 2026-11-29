import { createHash, randomBytes, randomInt } from 'node:crypto';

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

const firstDigest = '00'.repeat(32);
// previous is 32 bytes, salt is 32 bytes and the fixed-order JSON tuple is the final field.
export function auditDigest(previous, salt, transition) {
  checkId(previous);
  if (!(salt instanceof Uint8Array) || salt.length !== 32) throw new Error('invalid audit salt');
  return createHash('sha256').update('styx-reference/private-transition/v1\0')
    .update(Buffer.from(previous, 'hex')).update(salt).update(JSON.stringify(transition)).digest('hex');
}

// A single synchronous reference ledger. Secrets are checked inside this process.
// Its public method arguments and internal representation are unsuitable for network use.
export class ReferencePool {
  #accounts = new Map();
  #lots = new Map();
  #handles = new Map();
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

  // Privileged clear history for the negative control. Do not give this ledger to a public observer.
  events() {
    return this.#events.map(event => ({ ...event.clear }));
  }

  publicObserver() {
    return Object.freeze({ events: () => Object.freeze(this.#events.map(event => event.public)) });
  }

  // Give holders this restricted API. The diagnostic ledger and its clear history are private.
  holder() {
    return Object.freeze({
      amount: ({ handle, secret }) => this.#held(handle, secret).face,
      transfer: (order, newOwner) => this.transfer(order, newOwner),
      offerToStock: order => this.offerToStock(order),
      withdraw: (order, destination) => this.withdraw(order, destination),
    });
  }

  auditIntact() {
    let previous = firstDigest;
    for (const event of this.#events) {
      if (auditDigest(previous, event.salt, event.transition) !== event.public.digest) return false;
      previous = event.public.digest;
    }
    return true;
  }

  #event(action, lot, { party = null, nextOwner = null, replacement = null } = {}) {
    const transition = [action, lot.id, lot.face.toString(), lot.version.toString(), lot.owner, nextOwner, party, replacement];
    const salt = randomBytes(32);
    const digest = auditDigest(this.#events.at(-1)?.public.digest ?? firstDigest, salt, transition);
    let metadata = { action: 'internal' };
    if (action === 'seed' || action === 'shield') metadata = { action, payer: party, amount: lot.face };
    if (action === 'withdraw') metadata = { action, destination: party, amount: lot.face };
    return { salt, transition, clear: { ...metadata, action, id: lot.id }, public: Object.freeze({ ...metadata, digest }) };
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
  }

  // Voluntary, irrevocable contribution of collateral. Creates no operator spending right.
  seedStock({ secret, nonce, face }) {
    const payer = accountId(secret);
    const account = this.#fundingAccount(payer, nonce, face);
    const event = this.#event('seed', { id: this.#lots.size + 1, face, version: 0n, owner: null }, { party: payer });
    this.#fundStock(account, face);
    this.#events.push(event);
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
    const receipt = this.#freshReceipt();
    const event = this.#event('shield', older, { party: payer, nextOwner: newOwner, replacement: this.#lots.size + 1 });
    // Both state changes happen together after all preconditions have passed.
    this.#fundStock(account, face);
    older.state = 'held';
    older.owner = newOwner;
    older.version++;
    this.#handles.set(receipt.handle, older);
    this.#events.push(event);
    return receipt;
  }

  #freshReceipt() {
    let handle;
    do { handle = randomBytes(32).toString('hex'); } while (this.#handles.has(handle));
    return Object.freeze({ handle });
  }

  #held(handle, secret) {
    const owner = ownerId(secret);
    const lot = this.#handles.get(handle);
    if (!lot || lot.state !== 'held' || owner !== lot.owner) throw new Error('invalid or stale spending authorization');
    return lot;
  }

  transfer({ handle, secret }, newOwner) {
    const lot = this.#held(handle, secret);
    checkId(newOwner);
    if (newOwner === lot.owner) throw new Error('owner unchanged');
    const receipt = this.#freshReceipt();
    const event = this.#event('transfer', lot, { nextOwner: newOwner });
    lot.owner = newOwner;
    lot.version++;
    this.#handles.set(handle, null);
    this.#handles.set(receipt.handle, lot);
    this.#events.push(event);
    return receipt;
  }

  offerToStock({ handle, secret }) {
    const lot = this.#held(handle, secret);
    const event = this.#event('offer', lot);
    lot.owner = null;
    lot.state = 'stock';
    lot.version++;
    this.#handles.set(handle, null);
    this.#events.push(event);
  }

  withdraw({ handle, secret }, destination) {
    const lot = this.#held(handle, secret);
    const account = this.account(destination);
    const event = this.#event('withdraw', lot, { party: destination });
    lot.owner = null;
    lot.state = 'withdrawn';
    lot.version++;
    this.#handles.set(handle, null);
    this.#vault -= lot.face;
    this.#accounts.set(destination, { ...account, balance: account.balance + lot.face });
    this.#events.push(event);
    return lot.face;
  }
}
