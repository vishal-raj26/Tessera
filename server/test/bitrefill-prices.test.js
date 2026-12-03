import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { encode } from '@toon-format/toon';
import { createBitrefillPriceSupplier } from '../src/supplier/bitrefill-prices.js';
import { pickPackages } from '../src/pricing.js';
import { isolatedEnv } from './isolated-env.js';

const apple = { slug: 'apple-usa', name: 'Apple USA', countries: ['US'], currency: 'USD', type: 'giftcards', in_stock: true };
const detail = (over = {}) => ({
  id: 'apple-usa', name: 'Apple USA', country_code: 'US', currency: 'USD', in_stock: true,
  packages: [
    { package_value: '2', package_currency: 'USD', payment_price: '2.10', payment_currency: 'USD' },
    { package_value: '25', package_currency: 'USD', payment_price: '26.26', payment_currency: 'USD' },
    { package_value: '20', package_currency: 'USD', payment_price: '21.00', payment_currency: 'USD' },
  ],
  ...over,
});

// a fake MCP server: `search(query)` lists products, `details[slug]` describes one
function setup({ search = () => [apple], details = { 'apple-usa': detail() }, isError = false } = {}) {
  const calls = [];
  const supplier = createBitrefillPriceSupplier({
    apiKey: 'test-only', minIntervalMs: 0,
    fetchImpl: async (url, init) => {
      const request = JSON.parse(init.body);
      calls.push(request);
      assert.equal(init.headers.Authorization, 'Bearer test-only');
      const { name, arguments: args } = request.params;
      const data = name === 'search-products'
        ? (() => { const products = search(args.query); return { products, found: products.length }; })()
        : details[args.product_id];
      return new Response('event: message\ndata: ' + JSON.stringify({
        jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: encode(data ?? {}) }], ...(isError && { isError: true }) },
      }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  return { supplier, calls };
}

test('Bitrefill prices feed the cheapest-card picker; only read-only lookups are made', async () => {
  const { supplier, calls } = setup();
  const snap = await supplier.fetchSnapshot('US', 'appstore');
  assert.equal(snap.currency, 'USD');
  assert.equal(pickPackages(snap.packages, 22.4).faceValue, 24);
  assert.equal(pickPackages(snap.packages, 22.4).costUsd, 25.2);
  assert.ok(calls.every((c) => ['search-products', 'get-product-details'].includes(c.params.name)));
  assert.equal(calls.find((c) => c.params.name === 'get-product-details').params.arguments.currency, 'USD');
});

test('Apple credit listed under another name is found (India: "App Store & iTunes")', async () => {
  const inr = { slug: 'app-store-and-itunes-inr-india', name: 'App Store & iTunes India', countries: ['IN'], currency: 'INR', type: 'giftcards', in_stock: true };
  const { supplier } = setup({
    search: (q) => (q === 'App Store' ? [inr] : []),
    details: { [inr.slug]: { id: inr.slug, name: inr.name, country_code: 'IN', currency: 'INR', in_stock: true,
      packages: [{ package_value: '500', package_currency: 'INR', payment_price: '5.98', payment_currency: 'USD' }] } },
  });
  const snap = await supplier.fetchSnapshot('IN', 'appstore');
  assert.deepEqual(snap.packages.map((p) => [p.value, p.costUsd]), [[500, 5.98]]);
});

test('two Apple products in one country: each card value takes the cheaper price', async () => {
  const itunes = { ...apple, slug: 'itunes-usa', name: 'App Store & iTunes USA' };
  const { supplier } = setup({
    search: () => [apple, itunes],
    details: {
      'apple-usa': detail(),
      'itunes-usa': detail({ id: 'itunes-usa', name: 'App Store & iTunes USA',
        packages: [{ package_value: '25', package_currency: 'USD', payment_price: '25.50', payment_currency: 'USD' }] }),
    },
  });
  const snap = await supplier.fetchSnapshot('US', 'appstore');
  const card25 = snap.packages.find((p) => p.value === 25);
  assert.equal(card25.costUsd, 25.5);
  assert.equal(card25.productId, 'itunes-usa');
  assert.equal(snap.packages.length, 3);
});

test('out of stock, other countries, other currencies and look-alike brands are refused', async () => {
  for (const list of [
    [], [{ ...apple, in_stock: false }], [{ ...apple, countries: ['IN'] }], [{ ...apple, currency: 'CAD' }],
    [{ ...apple, name: "Applebee's USA" }], [{ ...apple, name: 'Google Play USA' }],
    [{ ...apple, name: 'Apple & Eve USA' }], [{ ...apple, name: 'Apple and Eve USA' }],
  ]) {
    const { supplier } = setup({ search: () => list });
    await assert.rejects(supplier.fetchSnapshot('US', 'appstore'), { authoritative: true });
  }
  // details that don't match what the search promised are skipped, leaving no cards
  for (const change of [{ in_stock: false }, { country_code: 'IN' }, { currency: 'CAD' }, { name: 'Google Play USA' },
    { packages: [{ package_value: '25', package_currency: 'USD', payment_price: '26', payment_currency: 'BTC' }] }]) {
    const { supplier } = setup({ details: { 'apple-usa': detail(change) } });
    await assert.rejects(supplier.fetchSnapshot('US', 'appstore'), { authoritative: true });
  }
});

test('MCP errors and a missing key are outages, never snapshots', async () => {
  const { supplier } = setup({ isError: true });
  await assert.rejects(supplier.fetchSnapshot('US', 'appstore'), (e) => /MCP/.test(e.message) && !e.authoritative);
  const noKey = createBitrefillPriceSupplier({ apiKey: '', minIntervalMs: 0, fetchImpl: () => assert.fail('no request without a key') });
  await assert.rejects(noKey.fetchSnapshot('US', 'appstore'), /BITREFILL_API_KEY/);
});

test('test fulfilment issues fake codes and never calls Bitrefill', async () => {
  const { supplier, calls } = setup();
  const codes = await supplier.purchase({ reference: 'o1', packages: [{ id: 'apple-usa<&>25', value: 25 }] });
  assert.equal(codes.length, 1);
  assert.match(codes[0].code, /^X[A-Z0-9]{15}$/);
  assert.equal(calls.length, 0);
});

// The server: bitrefill-prices can't take real money on mainnet, and runs normally on testnet.
async function boot(env) {
  const server = spawn(process.execPath, ['--no-warnings', 'src/index.js'], { env: isolatedEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  server.stderr.on('data', (d) => { err += d; });
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timeout: true }), 15000);
    server.stdout.on('data', (d) => {
      const m = String(d).match(/Tessera API on :(\d+)/);
      if (m) { clearTimeout(timer); resolve({ url: 'http://localhost:' + m[1] }); }
    });
    server.once('exit', (code) => { clearTimeout(timer); resolve({ exited: code }); });
  });
  return { server, err: () => err, ...result };
}
const servers = [];
after(async () => { for (const s of servers) if (s.exitCode === null) { s.kill(); await once(s, 'exit'); } });

test('SUPPLIER=bitrefill-prices refuses real money on mainnet', async () => {
  const b = await boot({ PORT: '8941', SUPPLIER: 'bitrefill-prices', PAYMENT_MODE: 'mock', TON_NETWORK: 'mainnet', STARS: 'on', BOT_TOKEN: '123:abc' });
  servers.push(b.server);
  assert.equal(b.exited, 1);
  assert.match(b.err(), /bitrefill-prices issues fake codes/);
});

test('SUPPLIER=bitrefill-prices on testnet keeps purchases on', async () => {
  const b = await boot({ PORT: '8942', SUPPLIER: 'bitrefill-prices', PAYMENT_MODE: 'mock', TON_NETWORK: 'testnet', STARS: 'off' });
  servers.push(b.server);
  assert.ok(b.url, `server did not start: ${b.err()}`);
  const config = await fetch(b.url + '/api/config').then((r) => r.json());
  assert.equal(config.supplier, 'bitrefill-prices');
  assert.equal(config.supplierLive, false);
  assert.equal(config.purchasesAvailable, true);
});

test('RELAY=live turns real deposits on while the app is on testnet', async () => {
  const b = await boot({ PORT: '8943', PAYMENT_MODE: 'mock', TON_NETWORK: 'testnet', STARS: 'off', RELAY: 'live' });
  servers.push(b.server);
  assert.ok(b.url, `server did not start: ${b.err()}`);
  const config = await fetch(b.url + '/api/config').then((r) => r.json());
  assert.equal(config.relay, 'live');
  assert.equal(config.network, 'testnet');
});

test('without RELAY=live a testnet app only simulates deposits', async () => {
  const b = await boot({ PORT: '8944', PAYMENT_MODE: 'mock', TON_NETWORK: 'testnet', STARS: 'off', RELAY: '' });
  servers.push(b.server);
  assert.ok(b.url, `server did not start: ${b.err()}`);
  assert.equal((await fetch(b.url + '/api/config').then((r) => r.json())).relay, 'test');
});
