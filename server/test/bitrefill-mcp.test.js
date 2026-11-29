import test from 'node:test';
import assert from 'node:assert/strict';
import { encode } from '@toon-format/toon';
import { createBitrefillPriceSupplier } from '../src/supplier/bitrefill-mcp.js';
import { pickPackages } from '../src/pricing.js';

const product = { slug: 'apple-usa', name: 'Apple USA', countries: ['US'], currency: 'USD', type: 'giftcards', in_stock: true };
const detail = {
  id: 'apple-usa', name: 'Apple USA', country_code: 'US', currency: 'USD', in_stock: true,
  packages: [
    { package_value: '2', package_currency: 'USD', payment_price: '2.10', payment_currency: 'USD' },
    { package_value: '25', package_currency: 'USD', payment_price: '26.26', payment_currency: 'USD' },
    { package_value: '20', package_currency: 'USD', payment_price: '21.00', payment_currency: 'USD' },
  ],
};
function setup(search = { products: [product], found: 1 }, result = detail, options = {}) {
  const calls = [];
  const supplier = createBitrefillPriceSupplier({
    apiKey: 'test-only', minIntervalMs: 0,
    fetchImpl: async (url, init) => {
      const request = JSON.parse(init.body);
      calls.push(request);
      assert.equal(init.headers.Authorization, 'Bearer test-only');
      const data = request.params.name === 'search-products' ? search : result;
      return new Response('event: message\ndata: ' + JSON.stringify({
        jsonrpc: '2.0', id: request.id,
        result: { content: [{ type: 'text', text: encode(data) }], ...options },
      }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  return { supplier, calls };
}

test('live MCP USD prices feed the existing cheapest combination picker', async () => {
  const { supplier, calls } = setup();
  const snapshot = await supplier.fetchSnapshot('US', 'appstore');
  assert.equal(snapshot.currency, 'USD');
  assert.equal(pickPackages(snapshot.packages, 22.4).faceValue, 24);
  assert.equal(pickPackages(snapshot.packages, 22.4).costUsd, 25.2);
  assert.equal(calls[0].params.arguments.country, 'US');
  assert.equal(calls[1].params.arguments.currency, 'USD');
  assert.ok(calls.every(c => ['search-products', 'get-product-details'].includes(c.params.name)));
  await assert.rejects(supplier.purchase({}), /pricing/);
  assert.equal(calls.length, 2);
});

test('stock, store, country and payment currency mismatches are refused', async () => {
  for (const change of [
    { in_stock: false }, { country_code: 'IN' }, { id: 'google-play-usa' },
    { name: 'Google Play USA' }, { currency: 'CAD' },
    { packages: [{ ...detail.packages[0], payment_currency: 'BTC' }] },
  ]) {
    const { supplier } = setup(undefined, { ...detail, ...change });
    await assert.rejects(supplier.fetchSnapshot('US', 'appstore'), { authoritative: true });
  }
});

test('unavailable or ambiguous products never fall back to another region or Applebees', async () => {
  for (const list of [
    [], [{ ...product, in_stock: false }], [{ ...product, countries: ['IN'] }],
    [{ ...product, name: "Applebee's USA" }], [product, { ...product, slug: 'second-apple' }],
  ]) {
    const { supplier, calls } = setup({ products: list, found: list.length });
    await assert.rejects(supplier.fetchSnapshot('US', 'appstore'), { authoritative: true });
    assert.equal(calls.length, 1);
  }
});

test('MCP tool errors never become supplier snapshots', async () => {
  const { supplier } = setup(undefined, undefined, { isError: true });
  await assert.rejects(supplier.fetchSnapshot('US', 'appstore'), /MCP/);
});
