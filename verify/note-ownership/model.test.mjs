import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { accountId, ownerId, ReferencePool, SOL } from './model.mjs';

const key = () => randomBytes(32);
const funding = (secret, face = SOL, nonce = 0n) => ({ secret, face, nonce });

test('1 SOL of older stock changes hands, reaches the recipient and exits once', () => {
  const [sponsor, depositor, alice, bob, destination] = Array.from({ length: 5 }, key);
  const finalAccount = accountId(destination);
  const pool = new ReferencePool([[accountId(sponsor), SOL], [accountId(depositor), SOL]]);
  const oldId = pool.seedStock(funding(sponsor));
  assert.equal(pool.account(accountId(sponsor)).balance, 0n);
  assert.deepEqual(pool.totals(), { vault: SOL, stock: SOL, held: 0n });

  const issued = pool.shield(funding(depositor), ownerId(alice));
  assert.equal(issued.id, oldId);
  assert.equal(pool.account(accountId(depositor)).balance, 0n);
  assert.equal(pool.lot(oldId).owner, ownerId(alice));
  assert.deepEqual(pool.totals(), { vault: 2n * SOL, stock: SOL, held: SOL });
  assert.throws(() => pool.shield(funding(depositor), ownerId(alice)), /funding authorization/);
  for (const wrongKey of [sponsor, depositor, key()]) {
    assert.throws(() => pool.withdraw({ ...issued, secret: wrongKey }, finalAccount), /spending authorization/);
  }

  const payment = { ...issued, secret: alice };
  const received = pool.transfer(payment, ownerId(bob));
  assert.equal(received.id, oldId);
  assert.equal(pool.lot(oldId).face, SOL);
  assert.equal(pool.lot(oldId).owner, ownerId(bob));
  assert.throws(() => pool.transfer(payment, ownerId(bob)), /stale/);
  assert.throws(() => pool.withdraw({ ...received, secret: alice }, finalAccount), /spending authorization/);
  assert.equal(pool.account(finalAccount).balance, 0n);

  const exit = { ...received, secret: bob };
  assert.equal(pool.withdraw(exit, finalAccount), SOL);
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
  assert.equal(pool.lot(issued.id).face, 2n * SOL);
});

test('consecutive shields allocate distinct older lots and a voluntary offer revokes its previous holder', () => {
  const [seed, payerA, payerB, payerC, a, b, c] = Array.from({ length: 7 }, key);
  const pool = new ReferencePool([seed, payerA, payerB, payerC].map(k => [accountId(k), SOL]));
  const original = pool.seedStock(funding(seed));
  const first = pool.shield(funding(payerA), ownerId(a));
  const second = pool.shield(funding(payerB), ownerId(b));
  assert.equal(first.id, original);
  assert.notEqual(second.id, first.id);
  assert.deepEqual(pool.totals(), { vault: 3n * SOL, stock: SOL, held: 2n * SOL });
  pool.offerToStock({ ...first, secret: a });
  assert.equal(pool.lot(original).state, 'stock');
  assert.equal(pool.lot(original).owner, null);
  assert.throws(() => pool.offerToStock({ ...first, secret: a }), /stale/);
  const third = pool.shield(funding(payerC), ownerId(c));
  assert.notEqual(third.id, second.id);
  assert.equal(pool.lot(third.id).owner, ownerId(c));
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
  assert(third.version > originalOrder.version);
  assert.throws(() => pool.transfer(originalOrder, ownerId(bob)), /stale/);
  assert.equal(pool.lot(third.id).owner, ownerId(alice));
});

test('with two identical payments, observable lot IDs reveal which payer funded each withdrawal', () => {
  const sponsor = key();
  const payers = [key(), key()];
  const beneficiaries = [key(), key()];
  const destinations = [accountId(key()), accountId(key())];
  const pool = new ReferencePool([[accountId(sponsor), 2n * SOL], ...payers.map(p => [accountId(p), SOL])]);
  pool.seedStock(funding(sponsor));
  pool.seedStock(funding(sponsor, SOL, 1n));
  const owners = [key(), key()];
  const lots = payers.map((payer, i) => pool.shield(funding(payer), ownerId(owners[i])));
  const receipts = lots.map((lot, i) => pool.transfer({ ...lot, secret: owners[i] }, ownerId(beneficiaries[i])));
  // Reverse the order of the exits. The observer does not get wallet secrets or a ground-truth pairing.
  for (const i of [1, 0]) pool.withdraw({ ...receipts[i], secret: beneficiaries[i] }, destinations[i]);
  const observed = pool.events();
  const links = observed.filter(e => e.action === 'withdraw').map(exit => {
    const path = observed.filter(e => e.id === exit.id);
    assert.deepEqual(path.map(e => e.action), ['shield', 'transfer', 'withdraw']);
    return [exit.destination, path[0].payer];
  });
  assert.deepEqual(new Map(links), new Map(destinations.map((destination, i) => [destination, accountId(payers[i])])));
});
