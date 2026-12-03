// Bitrefill prices, test fulfilment. SUPPLIER=bitrefill-prices.
// Card prices come from Bitrefill's catalog through its MCP server (read-only lookups with the owner's
// BITREFILL_API_KEY: search-products and get-product-details, nothing that buys). Orders are fulfilled
// with fake codes like the mock supplier, so the whole app can be tested on testnet with real prices.
// `live: false`, so index.js refuses to take real money on mainnet with it.
import crypto from 'node:crypto';
import { decode } from '@toon-format/toon';
import { REGIONS } from '../catalog.js';

/** The supplier answered that these cards can't be sold here (cache.js drops them at once). */
export class SupplierRefusal extends Error {
  constructor(message) { super(message); this.authoritative = true; }
}

// Apple credit only: "Apple <country>", "App Store & iTunes <country>", "Everything Apple"… but not other
// brands that start with the word Apple ("Apple & Eve" clothing in the Philippines, "Applebee's").
const matchesStore = (name, store) => store === 'play'
  ? /^Google Play\b/i.test(name)
  : /^(Apple\b|App Store\b|iTunes\b|Everything Apple\b)/i.test(name) && !/^Apple\s*(&|and)\s/i.test(name);

// Apple credit is listed under more than one name (e.g. India is only "App Store & iTunes India"),
// so the App Store search runs every query and merges the results.
const QUERIES = { appstore: ['Apple', 'App Store'], play: ['Google Play'] };
const MAX_PRODUCTS = 3; // at most this many matching products per store and country are priced

export function createBitrefillPriceSupplier({
  apiKey = process.env.BITREFILL_API_KEY, fetchImpl = fetch, now = Date.now, minIntervalMs = 2100,
} = {}) {
  let queue = Promise.resolve();
  let lastStart = 0;
  let id = 0;
  // one request at a time, spaced out: Bitrefill rate-limits
  function call(name, args) {
    const run = queue.then(async () => {
      if (!apiKey) throw new Error('BITREFILL_API_KEY is missing');
      const delay = minIntervalMs - (Date.now() - lastStart);
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      lastStart = Date.now();
      const requestId = ++id;
      const response = await fetchImpl('https://api.bitrefill.com/mcp', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { name, arguments: args } }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`Bitrefill MCP HTTP ${response.status}`);
      const text = await response.text();
      const messages = response.headers.get('content-type')?.includes('text/event-stream')
        ? text.split(/\r?\n\r?\n/).filter(Boolean).map((event) => {
          const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
          return data ? JSON.parse(data) : null;
        })
        : [JSON.parse(text)];
      const message = messages.find((m) => m?.id === requestId);
      if (message?.error || message?.result?.isError) throw new Error('Bitrefill MCP lookup refused');
      const content = message?.result?.content;
      if (!Array.isArray(content) || content.length !== 1 || content[0].type !== 'text') throw new Error('Unexpected Bitrefill MCP response');
      return decode(content[0].text);
    });
    queue = run.catch(() => {});
    return run;
  }

  async function productsFor(region, store, currency) {
    const found = new Map();
    for (const query of QUERIES[store]) {
      const search = await call('search-products', {
        query, country: region, intent: 'Check app store credit prices for Tessera', product_type: 'giftcard', per_page: 250,
      });
      if (!Array.isArray(search.products) || search.found > search.products.length) throw new Error('Incomplete Bitrefill product search');
      for (const p of search.products) {
        if (p.type === 'giftcards' && p.slug && p.countries?.length === 1 && p.countries[0] === region &&
          p.currency === currency && p.in_stock === true && matchesStore(p.name, store)) found.set(p.slug, p);
      }
    }
    return [...found.keys()].slice(0, MAX_PRODUCTS);
  }

  return {
    name: 'bitrefill-prices',
    live: false,
    async fetchSnapshot(region, store = 'appstore') {
      const currency = REGIONS[region]?.currency;
      if (!currency || !QUERIES[store]) throw new SupplierRefusal('Unknown store or region');
      const slugs = await productsFor(region, store, currency);
      if (!slugs.length) throw new SupplierRefusal(`Bitrefill has no ${store} credit in stock for ${region}`);
      // cheapest price for each card value across the matching products
      const best = new Map();
      for (const slug of slugs) {
        const product = await call('get-product-details', { product_id: slug, currency: 'USD' });
        if (product.id !== slug || product.country_code !== region || product.currency !== currency ||
          product.in_stock !== true || !matchesStore(product.name, store)) continue;
        for (const item of product.packages || []) {
          const value = Number(item.package_value);
          const costUsd = Number(item.payment_price);
          if (item.package_currency !== currency || item.payment_currency !== 'USD' ||
            !Number.isFinite(value) || value <= 0 || !Number.isFinite(costUsd) || costUsd <= 0) continue;
          const prev = best.get(value);
          if (!prev || costUsd < prev.costUsd) best.set(value, { id: `${slug}<&>${value}`, productId: slug, value, costUsd });
        }
      }
      const packages = [...best.values()].sort((a, b) => a.value - b.value);
      if (!packages.length) throw new SupplierRefusal(`Bitrefill has no verified USD prices for ${store} ${region}`);
      return {
        region, store, currency, productId: slugs.join('+'), packages, fetchedAt: now(),
        source: `bitrefill-mcp:${slugs.join('+')}`, live: false,
      };
    },
    // Test fulfilment only: fake codes, like the mock supplier. Nothing is bought from Bitrefill.
    async purchase({ packages, reference }) {
      await new Promise((r) => setTimeout(r, 1200));
      return packages.map((p) => ({
        packageId: p.id,
        value: p.value,
        code: 'X' + crypto.randomBytes(12).toString('base64').replace(/[^A-Z0-9]/gi, '').toUpperCase().padEnd(15, 'Q').slice(0, 15),
        supplierRef: `test_${reference}_${p.value}`,
      }));
    },
  };
}
