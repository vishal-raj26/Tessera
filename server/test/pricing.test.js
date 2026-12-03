// The pricing rules on their own: credit and tax, strict supplier matching, freshness, the card picker
// against brute force, and the supplier cache (with a small fake supplier). Supplier data comes from the
// recorded storefront fixture (mock) or from synthetic snapshots made here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requiredCredit, usableCards, pickPackages, SupplierUnavailable } from '../src/pricing.js';
import { createMockSupplier, mockSupplier } from '../src/supplier/mock.js';
import { cachedSupplier } from '../src/supplier/cache.js';

const T0 = Date.UTC(2026, 10, 2, 12);
const snapUS = (over = {}) => ({
  region: 'US', store: 'appstore', currency: 'USD', productId: 'p-us', fetchedAt: T0, source: 'test', live: false,
  packages: [{ id: 'a', productId: 'p-us', value: 10, costUsd: 10.5 }, { id: 'b', productId: 'p-us', value: 25, costUsd: 26.25 }],
  ...over,
});
const unavailable = (fn, code) => assert.throws(fn, (e) => e instanceof SupplierUnavailable && e.code === code, `expected ${code}`);

// ---- credit and tax ----

test('credit: price plus tax, rounded up to the cent, never short', () => {
  assert.equal(requiredCredit(20, 0.12), 22.4);
  assert.equal(requiredCredit(19.99, 0.12), 22.39); // 22.3888 -> up
  assert.equal(requiredCredit(124.99, 0.15), 143.74); // 143.7385 -> up
  assert.equal(requiredCredit(20, 0), 20);
  assert.equal(requiredCredit(0, 0.1), null);
  assert.throws(() => requiredCredit(20, -0.1));
  assert.throws(() => requiredCredit(20, 1.5));
});

// ---- strict matching ----

test('matching: only the exact store, country and currency are used', () => {
  const want = { region: 'US', store: 'appstore', currency: 'USD', now: T0, maxAgeMs: 60e3 };
  assert.equal(usableCards(snapUS(), want).length, 2);
  unavailable(() => usableCards(snapUS({ store: 'play' }), want), 'mismatch');
  unavailable(() => usableCards(snapUS({ region: 'CA' }), want), 'mismatch');
  unavailable(() => usableCards(snapUS({ currency: 'CAD' }), want), 'mismatch');
  unavailable(() => usableCards(null, want), 'none');
  // EUR cards are never used for a US price, and the other way round
  unavailable(() => usableCards(snapUS({ region: 'DE', currency: 'EUR' }), want), 'mismatch');
});

test('matching: cards from another product, unavailable or without a cost are dropped', () => {
  const s = snapUS({ packages: [
    { id: 'ok', productId: 'p-us', value: 10, costUsd: 10.5 },
    { id: 'other-product', productId: 'p-ca', value: 25, costUsd: 1 },
    { id: 'sold-out', productId: 'p-us', value: 50, costUsd: 52.5, available: false },
    { id: 'no-cost', productId: 'p-us', value: 100, costUsd: NaN },
    { id: 'zero', productId: 'p-us', value: 0, costUsd: 1 },
  ] });
  assert.deepEqual(usableCards(s, { region: 'US', store: 'appstore', currency: 'USD' }).map((c) => c.id), ['ok']);
  unavailable(() => usableCards(snapUS({ packages: [] }), { region: 'US', store: 'appstore', currency: 'USD' }), 'empty');
});

test('freshness: data older than the limit is refused, never priced', () => {
  const want = { region: 'US', store: 'appstore', currency: 'USD', maxAgeMs: 30 * 60e3 };
  assert.ok(usableCards(snapUS(), { ...want, now: T0 + 29 * 60e3 }));
  unavailable(() => usableCards(snapUS(), { ...want, now: T0 + 31 * 60e3 }), 'stale');
  unavailable(() => usableCards(snapUS({ fetchedAt: undefined }), { ...want, now: T0 }), 'stale');
});

// ---- the picker: least supplier cost, then fewer codes, then less leftover ----

test('picker: minimises supplier cost even with more codes and more leftover credit', () => {
  // need 30: one 50 card costs 40; three 10s cost 33 (cheaper, more codes); 25 + 10 costs 36
  const cards = [{ id: 'ten', value: 10, costUsd: 11 }, { id: 'tf', value: 25, costUsd: 25 }, { id: 'fifty', value: 50, costUsd: 40 }];
  const a = pickPackages(cards, 30);
  assert.deepEqual(a.packages.map((p) => p.id), ['ten', 'ten', 'ten']);
  assert.equal(a.costUsd, 33);
  // need 41: 50 for $40 beats 25+10+10 ($47), despite 9 of leftover credit
  assert.deepEqual(pickPackages(cards, 41).packages.map((p) => p.id), ['fifty']);
});

test('picker: equal cost -> fewer codes, then less leftover', () => {
  const fewer = [{ id: 's', value: 10, costUsd: 10 }, { id: 'l', value: 20, costUsd: 20 }];
  assert.deepEqual(pickPackages(fewer, 20).packages.map((p) => p.id), ['l']);
  // two single cards cost the same; 25 leaves less over than 30
  const leftover = [{ id: 'x25', value: 25, costUsd: 30 }, { id: 'x30', value: 30, costUsd: 30 }];
  assert.deepEqual(pickPackages(leftover, 24).packages.map((p) => p.id), ['x25']);
});

test('picker: only denominations that exist are used (recorded US App Store cards start at $10)', async () => {
  const { packages } = await mockSupplier.fetchSnapshot('US', 'appstore');
  const values = new Set(packages.map((p) => p.value));
  assert.ok(!values.has(2) && !values.has(60), 'no $2 or $60 card in the recording');
  for (const need of [5, 22.4, 66, 67.17, 143.74, 1679.94]) {
    const pick = pickPackages(packages, need);
    assert.ok(pick.packages.every((p) => values.has(p.value)), `${need}`);
    assert.ok(pick.faceValue >= need);
  }
  // removing a card that would be chosen makes the picker use the next cheapest mix, not invent one
  const no25 = packages.filter((p) => p.value !== 25);
  const pick = pickPackages(no25, 22.4);
  assert.ok(pick.packages.every((p) => p.value !== 25));
  assert.ok(pick.faceValue >= 22.4);
});

/** Every multiset of up to maxCodes cards that covers `need`: the reference answer. */
function bruteForce(cards, need, maxCodes) {
  let best = null;
  const cur = [];
  (function walk(from, face, cost) {
    if (face >= need - 1e-9) {
      const cand = { cost: Math.round(cost * 100) / 100, codes: cur.length, face };
      if (!best || cand.cost < best.cost - 1e-9 || (Math.abs(cand.cost - best.cost) <= 1e-9 && (cand.codes < best.codes || (cand.codes === best.codes && cand.face < best.face)))) best = cand;
      return;
    }
    if (cur.length === maxCodes) return;
    for (let i = from; i < cards.length; i++) { cur.push(cards[i]); walk(i, face + cards[i].value, cost + cards[i].costUsd); cur.pop(); }
  })(0, 0, 0);
  return best;
}

test('picker: matches brute force on the recorded cards and on random card sets (cost, codes, leftover)', async () => {
  const recorded = createMockSupplier();
  const sets = [
    (await recorded.fetchSnapshot('US', 'appstore')).packages,
    (await recorded.fetchSnapshot('US', 'play')).packages,
    (await recorded.fetchSnapshot('DE', 'appstore')).packages,
  ];
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let t = 0; t < 120; t++) {
    const vals = [...new Set(Array.from({ length: 2 + Math.floor(rnd() * 4) }, () => [5, 10, 15, 20, 25, 30, 50, 75, 100][Math.floor(rnd() * 9)]))];
    sets.push(vals.map((v, i) => ({ id: `r${i}`, value: v, costUsd: Math.round(v * (0.9 + rnd() * 0.2) * 100) / 100 })));
  }
  let checked = 0;
  for (const [si, cards] of sets.entries()) {
    for (let k = 0; k < (si < 3 ? 25 : 3); k++) {
      const need = Math.round((3 + rnd() * (si < 3 ? 900 : 160)) * 100) / 100;
      const maxCodes = si < 3 ? 6 : 1 + Math.floor(rnd() * 5);
      const want = bruteForce(cards, need, maxCodes);
      const got = pickPackages(cards, need, maxCodes);
      if (!want) { assert.equal(got, null, `set ${si} need ${need}`); continue; }
      assert.equal(got.costUsd, want.cost, `set ${si} need ${need}: cost`);
      assert.equal(got.packages.length, want.codes, `set ${si} need ${need}: codes`);
      assert.equal(got.faceValue, Math.round(want.face * 100) / 100, `set ${si} need ${need}: leftover`);
      checked++;
    }
  }
  assert.ok(checked > 200, `${checked} cases`);
});

// ---- mock supplier: recorded data only ----

test('mock supplier: recorded stores only, labelled as a fixture, never live', async () => {
  const us = await mockSupplier.fetchSnapshot('US', 'appstore');
  assert.equal(us.live, false);
  assert.match(us.source, /^fixture:storefront-/);
  assert.equal(us.currency, 'USD');
  const de = await mockSupplier.fetchSnapshot('DE', 'appstore');
  assert.equal(de.currency, 'EUR');
  assert.ok(de.packages.every((p) => p.productId === de.productId));
  await assert.rejects(() => mockSupplier.fetchSnapshot('GB', 'appstore'), /no recorded cards/);
  await assert.rejects(() => mockSupplier.fetchSnapshot('DE', 'play'), /no recorded cards/);
});

// ---- cache: stale and unavailable supplier data ----

test('cache: a failing supplier keeps the last data only until it is too old', async () => {
  let clock = T0;
  let fail = false;
  let calls = 0;
  const inner = { name: 'x', live: true, async fetchSnapshot(region, store) { calls++; if (fail) throw new Error('down'); return snapUS({ region, store, fetchedAt: clock }); } };
  const c = cachedSupplier(inner, { ttlMs: 5 * 60e3, maxAgeMs: 30 * 60e3, retryMs: 60e3, now: () => clock, log: {} });
  const want = (now) => ({ region: 'US', store: 'appstore', currency: 'USD', now, maxAgeMs: c.maxAgeMs });
  assert.equal(usableCards(await c.snapshot('US'), want(clock)).length, 2);
  fail = true;
  clock += 10 * 60e3; // past ttl: background refresh fails, old data still fresh enough
  assert.ok(usableCards(await c.snapshot('US'), want(clock)));
  await new Promise((r) => setImmediate(r));
  assert.match(c.status()[0].error, /down/);
  const before = calls;
  await c.snapshot('US'); // within retryMs: no new request
  assert.equal(calls, before);
  clock += 25 * 60e3; // 35 min old: refused
  const old = await c.snapshot('US');
  unavailable(() => usableCards(old, want(clock)), 'stale');
  assert.equal(c.status()[0].fresh, false);
  fail = false;
  clock += 2 * 60e3;
  assert.ok(usableCards(await c.snapshot('US'), want(clock)), 'recovers once the supplier answers');
});

test('cache: concurrent quotes share one fetch', async () => {
  let calls = 0;
  const inner = { name: 'x', live: true, async fetchSnapshot(region, store) { calls++; await new Promise((r) => setTimeout(r, 20)); return snapUS({ region, store, fetchedAt: Date.now() }); } };
  const c = cachedSupplier(inner, { log: {} });
  const all = await Promise.all(Array.from({ length: 8 }, () => c.snapshot('US')));
  assert.equal(calls, 1);
  assert.ok(all.every((s) => s && s.packages.length === 2));
});

test('picker: never more than 20 codes in one order', () => {
  const tiny = [{ id: 't', value: 10, costUsd: 10 }];
  assert.equal(pickPackages(tiny, 200).packages.length, 20);
  assert.equal(pickPackages(tiny, 201), null);
});

// ---- cache: a supplier that refuses (out of stock, gone) vs one that fails (timeout) ----

// A refusal is authoritative: the supplier says the cards can't be sold. Anything else is transient.
const refusal = (msg) => Object.assign(new Error(msg), { authoritative: true });

// A controllable fake supplier for one product. `stock` false -> it refuses; `fetchError` -> a transient
// failure; `hold()` makes the next snapshot fetch capture its answer now and finish only on release().
function fakeSupplier(clock = () => T0) {
  const s = {
    stock: true, fetchError: null, purchaseError: null, held: null, purchases: 0,
    name: 'fake', live: true,
    hold() { let release; const gate = new Promise((r) => { release = r; }); s.held = { gate }; return () => release(); },
    async fetchSnapshot(region, store) {
      const captured = s.stock;
      const err = s.fetchError;
      if (s.held) { const { gate } = s.held; s.held = null; await gate; }
      if (err) throw err;
      if (!captured) throw refusal('product apple-usa is out of stock');
      return { region, store, currency: 'USD', productId: 'apple-usa', fetchedAt: clock(), source: 'fake', live: true,
        packages: [{ id: 'apple-usa<&>25', productId: 'apple-usa', value: 25, costUsd: 26 }] };
    },
    async purchase({ packages }) {
      if (s.purchaseError) throw s.purchaseError;
      if (!s.stock) throw refusal('product apple-usa is not available now');
      s.purchases++;
      return packages.map((p, i) => ({ code: `CODE${i}`, value: p.value }));
    },
  };
  return s;
}
const want = (now, store = 'appstore') => ({ region: 'US', store, currency: 'USD', now, maxAgeMs: 30 * 60e3 });

test('cache: a stockout drops cached cards at once; an outage keeps them; back in stock sells again', async () => {
  let clock = T0;
  const f = fakeSupplier(() => clock);
  const c = cachedSupplier(f, { ttlMs: 5 * 60e3, maxAgeMs: 30 * 60e3, retryMs: 60e3, now: () => clock, log: {} });
  assert.equal(usableCards(await c.snapshot('US'), want(clock)).length, 1);

  f.fetchError = new Error('timeout');
  clock += 6 * 60e3;
  await c.snapshot('US'); await new Promise((r) => setTimeout(r, 0));
  assert.equal(usableCards(await c.snapshot('US'), want(clock)).length, 1, 'an outage keeps the old cards');
  assert.match(c.status()[0].error, /timeout/);

  f.fetchError = null; f.stock = false;
  clock += 2 * 60e3;
  await c.snapshot('US'); await new Promise((r) => setTimeout(r, 0));
  assert.equal(await c.snapshot('US'), null, 'no cached cards after a stockout');
  assert.equal(c.status()[0].fresh, false);
  assert.equal(c.status()[0].cards, 0);
  assert.match(c.status()[0].error, /out of stock/);

  f.stock = true;
  clock += 2 * 60e3;
  assert.equal(usableCards(await c.snapshot('US'), want(clock)).length, 1);
});

test('cache: a refused purchase drops that product\'s cached cards at once', async () => {
  const f = fakeSupplier();
  const c = cachedSupplier(f, { now: () => T0, log: {} });
  const cards = usableCards(await c.snapshot('US'), want(T0));
  f.stock = false;
  await assert.rejects(() => c.purchase({ packages: cards, reference: 'o1' }), (e) => e.authoritative === true);
  assert.equal(f.purchases, 0);
  assert.equal(await c.snapshot('US'), null, 'no cached cards right after the refusal');
  assert.match(c.status()[0].error, /purchase refused/);
});

test('cache: a transient purchase failure keeps the cached cards', async () => {
  const f = fakeSupplier();
  const c = cachedSupplier(f, { now: () => T0, log: {} });
  const cards = usableCards(await c.snapshot('US'), want(T0));
  f.purchaseError = new Error('socket hang up');
  await assert.rejects(() => c.purchase({ packages: cards, reference: 'o2' }), (e) => !e.authoritative);
  assert.equal(usableCards(await c.snapshot('US'), want(T0)).length, 1);
  assert.equal(c.status()[0].error, null);
});

test('cache: a refresh that started before a purchase refusal cannot bring the cards back', async () => {
  let clock = T0;
  const f = fakeSupplier(() => clock);
  const c = cachedSupplier(f, { ttlMs: 5 * 60e3, maxAgeMs: 30 * 60e3, retryMs: 60e3, now: () => clock, log: {} });
  const cards = usableCards(await c.snapshot('US'), want(clock));
  clock += 6 * 60e3;
  const release = f.hold(); // a slow background refresh captures in-stock data
  await c.snapshot('US'); await new Promise((r) => setTimeout(r, 0));
  f.stock = false; // meanwhile the product goes out of stock and a purchase is refused
  await assert.rejects(() => c.purchase({ packages: cards, reference: 'o3' }), (e) => e.authoritative === true);
  release(); await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.status()[0].cards, 0, 'the older in-stock answer is ignored');
  assert.match(c.status()[0].error, /purchase refused/);
  clock += 61e3;
  assert.equal(await c.snapshot('US'), null, 'still out of stock');
  f.stock = true;
  clock += 61e3;
  assert.equal(usableCards(await c.snapshot('US'), want(clock)).length, 1, 'back once the supplier has it again');
});

test('cache: an older refresh that fails after a refusal does not overwrite the recorded refusal', async () => {
  let clock = T0;
  const f = fakeSupplier(() => clock);
  const c = cachedSupplier(f, { ttlMs: 5 * 60e3, retryMs: 60e3, now: () => clock, log: {} });
  const cards = usableCards(await c.snapshot('US'), want(clock));
  clock += 6 * 60e3;
  f.fetchError = new Error('socket hang up');
  const release = f.hold();
  await c.snapshot('US'); await new Promise((r) => setTimeout(r, 0));
  f.fetchError = null; f.stock = false;
  await assert.rejects(() => c.purchase({ packages: cards, reference: 'o4' }), (e) => e.authoritative === true);
  release(); await new Promise((r) => setTimeout(r, 10));
  assert.match(c.status()[0].error, /purchase refused/);
  assert.equal(c.status()[0].cards, 0);
});

test('cache: a first fetch still running when its product is refused cannot restore it either', async () => {
  const f = fakeSupplier();
  const c = cachedSupplier(f, { now: () => T0, log: {} });
  const release = f.hold();
  const first = c.snapshot('US'); // nothing cached yet: waits on the slow first fetch (in stock)
  await new Promise((r) => setTimeout(r, 0));
  f.stock = false;
  const pk = [{ id: 'apple-usa<&>25', productId: 'apple-usa', value: 25, costUsd: 26 }];
  await assert.rejects(() => c.purchase({ packages: pk, reference: 'o5' }), (e) => e.authoritative === true);
  release();
  assert.equal(await first, null, 'the in-stock answer from before the refusal is ignored');
  assert.equal(c.status()[0].cards, 0);
});
