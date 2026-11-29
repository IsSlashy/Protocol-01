import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { accountId, auditDigest, ownerId, ReferencePool, SOL } from './model.mjs';

const key = () => randomBytes(32);
const funding = (secret, face = SOL, nonce = 0n) => ({ secret, face, nonce });

test('1 SOL of older stock changes hands, reaches the recipient and exits once', () => {
  const [sponsor, depositor, alice, bob, destination] = Array.from({ length: 5 }, key);
  const finalAccount = accountId(destination);
  const pool = new ReferencePool([[accountId(sponsor), SOL], [accountId(depositor), SOL]]);
  pool.seedStock(funding(sponsor));
  const oldId = pool.events().at(-1).id;
  assert.equal(pool.account(accountId(sponsor)).balance, 0n);
  assert.deepEqual(pool.totals(), { vault: SOL, stock: SOL, held: 0n });

  const issued = pool.shield(funding(depositor), ownerId(alice));
  assert.equal(pool.events().at(-1).id, oldId);
  assert.equal(pool.account(accountId(depositor)).balance, 0n);
  assert.equal(pool.lot(oldId).owner, ownerId(alice));
  assert.deepEqual(pool.totals(), { vault: 2n * SOL, stock: SOL, held: SOL });
  assert.throws(() => pool.shield(funding(depositor), ownerId(alice)), /funding authorization/);
  for (const wrongKey of [sponsor, depositor, key()]) {
    assert.throws(() => pool.withdraw({ ...issued, secret: wrongKey }, finalAccount), /spending authorization/);
  }

  const payment = { ...issued, secret: alice };
  const holder = pool.holder();
  const received = holder.transfer(payment, ownerId(bob));
  assert.equal(pool.events().at(-1).id, oldId);
  assert.equal(holder.amount({ ...received, secret: bob }), SOL);
  assert.equal(pool.lot(oldId).owner, ownerId(bob));
  assert.throws(() => pool.transfer(payment, ownerId(bob)), /stale/);
  assert.throws(() => pool.withdraw({ ...received, secret: alice }, finalAccount), /spending authorization/);
  assert.equal(pool.account(finalAccount).balance, 0n);

  const exit = { ...received, secret: bob };
  assert.equal(holder.withdraw(exit, finalAccount), SOL);
  assert.equal(pool.account(finalAccount).balance, SOL);
  assert.deepEqual(pool.totals(), { vault: SOL, stock: SOL, held: 0n });
  assert.throws(() => pool.withdraw(exit, finalAccount), /stale/);
  assert.equal(pool.account(finalAccount).balance, SOL);
});

test('a missing, mismatched or invalid lot leaves the shield principal and nonce intact', () => {
  const [sponsor, payer, receiver] = Array.from({ length: 3 }, key);
  const pool = new ReferencePool([[accountId(sponsor), 2n * SOL], [accountId(payer), 3n * SOL]]);
  const submit = (face, receiverId = ownerId(receiver)) => pool.shield(funding(payer, face), receiverId);
  assert.throws(() => submit(SOL), /no older stock/);
  pool.seedStock(funding(sponsor, 2n * SOL));
  assert.throws(() => submit(SOL), /no older stock/);
  assert.throws(() => submit(2n * SOL, 'invalid'), /invalid commitment/);
  assert.throws(() => submit(500_000_000n), /invalid denomination/);
  assert.throws(() => submit(4n * SOL), /insufficient balance/);
  assert.deepEqual(pool.account(accountId(payer)), { balance: 3n * SOL, nonce: 0n });
  assert.deepEqual(pool.totals(), { vault: 2n * SOL, stock: 2n * SOL, held: 0n });
  const issued = submit(2n * SOL);
  assert.equal(pool.holder().amount({ ...issued, secret: receiver }), 2n * SOL);
});

test('consecutive shields allocate distinct older lots and a voluntary offer revokes its previous holder', () => {
  const [seed, payerA, payerB, payerC, a, b, c] = Array.from({ length: 7 }, key);
  const pool = new ReferencePool([seed, payerA, payerB, payerC].map(k => [accountId(k), SOL]));
  pool.seedStock(funding(seed));
  const original = pool.events().at(-1).id;
  const first = pool.shield(funding(payerA), ownerId(a));
  const second = pool.shield(funding(payerB), ownerId(b));
  const [firstAllocation, secondAllocation] = pool.events().filter(e => e.action === 'shield');
  assert.equal(firstAllocation.id, original);
  assert.notEqual(secondAllocation.id, firstAllocation.id);
  assert.deepEqual(pool.totals(), { vault: 3n * SOL, stock: SOL, held: 2n * SOL });
  pool.offerToStock({ ...first, secret: a });
  assert.equal(pool.lot(original).state, 'stock');
  assert.equal(pool.lot(original).owner, null);
  assert.throws(() => pool.offerToStock({ ...first, secret: a }), /stale/);
  const third = pool.shield(funding(payerC), ownerId(c));
  assert.notEqual(pool.events().at(-1).id, secondAllocation.id);
  assert.equal(pool.holder().amount({ ...third, secret: c }), SOL);
  assert.equal(pool.holder().amount({ ...second, secret: b }), SOL);
  assert.throws(() => pool.transfer({ ...third, secret: a }, ownerId(b)), /spending authorization/);
  assert.deepEqual(pool.totals(), { vault: 4n * SOL, stock: 2n * SOL, held: 2n * SOL });
});

test('returning to the same owner commitment cannot revive an earlier authorization', () => {
  const [funder, payer, alice, bob] = Array.from({ length: 4 }, key);
  const pool = new ReferencePool([[accountId(funder), SOL], [accountId(payer), SOL]]);
  pool.seedStock(funding(funder));
  const first = pool.shield(funding(payer), ownerId(alice));
  const originalOrder = { ...first, secret: alice };
  const second = pool.transfer(originalOrder, ownerId(bob));
  const third = pool.transfer({ ...second, secret: bob }, ownerId(alice));
  assert.equal(new Set([first.handle, second.handle, third.handle]).size, 3);
  assert.throws(() => pool.transfer(originalOrder, ownerId(bob)), /stale/);
  assert.equal(pool.holder().amount({ ...third, secret: alice }), SOL);
});

test('the beneficiary receives only a fresh random handle and sees only the value they can spend', () => {
  const [sponsor, payer, alice, bob] = Array.from({ length: 4 }, key);
  const pool = new ReferencePool([[accountId(sponsor), SOL], [accountId(payer), SOL]]);
  assert.equal(pool.seedStock(funding(sponsor)), undefined);
  const lotId = pool.events().at(-1).id;
  const issued = pool.shield(funding(payer), ownerId(alice));
  const holder = pool.holder();
  const delivered = holder.transfer({ ...issued, secret: alice }, ownerId(bob));
  for (const receipt of [issued, delivered]) {
    assert.deepEqual(Object.keys(receipt), ['handle']);
    assert.match(receipt.handle, /^[0-9a-f]{64}$/);
    assert(Object.isFrozen(receipt));
  }
  assert.notEqual(delivered.handle, issued.handle);
  assert.deepEqual(Object.keys(holder).sort(), ['amount', 'offerToStock', 'transfer', 'withdraw']);
  assert.equal(holder.amount({ ...delivered, secret: bob }), SOL);
  const oldOwnerQuery = () => holder.amount({ ...delivered, secret: alice });
  const refusal = /^Error: invalid or stale spending authorization$/;
  assert.throws(oldOwnerQuery, refusal);
  assert.throws(() => holder.amount({ ...issued, secret: bob }), /stale/);
  assert.throws(() => holder.amount({ id: lotId, version: pool.lot(lotId).version, secret: bob }), /stale/);
  for (const event of pool.publicObserver().events()) {
    assert(!Object.values(event).includes(issued.handle));
    assert(!Object.values(event).includes(delivered.handle));
  }
  assert.equal(pool.events().at(-1).id, lotId);
  holder.withdraw({ ...delivered, secret: bob }, accountId(key()));
  assert.throws(oldOwnerQuery, refusal);
});

function actors() {
  return { sponsor: key(), payers: [key(), key()], owners: [key(), key()], beneficiaries: [key(), key()], destinations: [accountId(key()), accountId(key())] };
}

function twoPayments({ sponsor, payers, owners, beneficiaries, destinations }, swap) {
  const pool = new ReferencePool([[accountId(sponsor), 2n * SOL], ...payers.map(p => [accountId(p), SOL])]);
  pool.seedStock(funding(sponsor));
  pool.seedStock(funding(sponsor, SOL, 1n));
  const lots = payers.map((payer, i) => pool.shield(funding(payer), ownerId(owners[i])));
  const partner = i => swap ? 1 - i : i;
  const receipts = lots.map((lot, i) => pool.transfer({ ...lot, secret: owners[i] }, ownerId(beneficiaries[partner(i)])));
  // Reverse the order of the exits. The observer does not get wallet secrets or a ground-truth pairing.
  for (const i of [1, 0]) pool.withdraw({ ...receipts[partner(i)], secret: beneficiaries[i] }, destinations[i]);
  return pool;
}

function stableIdLinks(observed) {
  const links = observed.filter(e => e.action === 'withdraw').map(exit => {
    const path = observed.filter(e => e.id === exit.id && e.action !== 'seed');
    assert.deepEqual(path.map(e => e.action), ['shield', 'transfer', 'withdraw']);
    return [exit.destination, path[0].payer];
  });
  return new Map(links);
}

test('with two identical payments, observable lot IDs reveal which payer funded each withdrawal', () => {
  const people = actors();
  const links = stableIdLinks(twoPayments(people, false).events());
  assert.deepEqual(links, new Map(people.destinations.map((destination, i) => [destination, accountId(people.payers[i])])));
});

test('swapping both private recipients preserves every public field except the fresh audit digests', () => {
  const people = actors();
  const straight = twoPayments(people, false);
  const crossed = twoPayments(people, true);
  assert.notDeepEqual(stableIdLinks(straight.events()), stableIdLinks(crossed.events()));
  const metadata = pool => {
    const observer = pool.publicObserver();
    assert.deepEqual(Object.keys(observer), ['events']);
    const rows = observer.events();
    assert(Object.isFrozen(rows) && rows.every(Object.isFrozen));
    for (const row of rows) {
      const allowed = { seed: ['amount','digest','payer'], shield: ['amount','digest','payer'],
        internal: ['digest'], withdraw: ['amount','destination','digest'] }[row.action];
      assert.deepEqual(Object.keys(row).sort(), [...allowed, 'action'].sort());
    }
    assert(pool.auditIntact());
    return rows.map(({ digest, ...data }) => data);
  };
  assert.deepEqual(metadata(straight), metadata(crossed));
  const rows = [...straight.publicObserver().events(), ...crossed.publicObserver().events()];
  assert(rows.every(e => /^[0-9a-f]{64}$/.test(e.digest)));
  assert.equal(new Set(rows.map(e => e.digest)).size, rows.length);
});

test('the audit digest binds the private change, fresh salt and preceding digest', () => {
  const previous = '00'.repeat(32);
  const salt = key();
  const transition = ['transfer', 1, SOL.toString(), '1', ownerId(key()), ownerId(key()), null, null];
  const original = auditDigest(previous, salt, transition);
  assert.equal(original, auditDigest(previous, salt, [...transition]));
  assert.notEqual(original, auditDigest('01'.repeat(32), salt, transition));
  assert.notEqual(original, auditDigest(previous, key(), transition));
  for (const index of [1, 3, 4, 5]) {
    const changed = [...transition];
    changed[index] = null;
    assert.notEqual(original, auditDigest(previous, salt, changed));
  }
});

test('a single compatible shield before the only withdrawal still identifies a candidate', () => {
  const [sponsor, payer, sender, receiver, dest] = Array.from({ length: 5 }, key);
  const pool = new ReferencePool([[accountId(sponsor), SOL], [accountId(payer), SOL]]);
  pool.seedStock(funding(sponsor));
  const note = pool.shield(funding(payer), ownerId(sender));
  const received = pool.transfer({ ...note, secret: sender }, ownerId(receiver));
  pool.withdraw({ ...received, secret: receiver }, accountId(dest));
  const rows = pool.publicObserver().events();
  const i = rows.findIndex(e => e.action === 'withdraw');
  const candidates = rows.slice(0, i).filter(e => e.action === 'shield' && e.amount === rows[i].amount);
  assert.deepEqual(candidates.map(e => e.payer), [accountId(payer)]);
  assert.equal(rows[i].destination, accountId(dest));
});
