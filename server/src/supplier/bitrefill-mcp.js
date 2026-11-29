import { decode } from '@toon-format/toon';
import { REGIONS } from '../catalog.js';
import { SupplierRefusal } from './bitrefill.js';

const matchesStore = (name, store) => store === 'play'
  ? /^Google Play\b/i.test(name)
  : /^(Apple\b|App Store\b|iTunes\b)/i.test(name);

// Price lookup only. No purchase tool is exposed by this client.
export function createBitrefillPriceSupplier({
  apiKey = process.env.BITREFILL_API_KEY, fetchImpl = fetch, now = Date.now,
  minIntervalMs = 2100, productIds = { 'appstore:IN': 'app-store-and-itunes-inr-india' },
} = {}) {
  let queue = Promise.resolve();
  let lastStart = 0;
  let id = 0;
  async function call(name, args) {
    const run = queue.then(async () => {
      if (!apiKey) throw new Error('BITREFILL_API_KEY is missing');
      const delay = minIntervalMs - (Date.now() - lastStart);
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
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
      let messages;
      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        messages = text.split(/\r?\n\r?\n/).filter(Boolean).map(event => {
          const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          return data ? JSON.parse(data) : null;
        });
      } else {
        messages = [JSON.parse(text)];
      }
      const message = messages.find(entry => entry?.id === requestId);
      if (message?.error || message?.result?.isError) throw new Error('Bitrefill MCP lookup refused');
      const content = message?.result?.content;
      if (!Array.isArray(content) || content.length !== 1 || content[0].type !== 'text') throw new Error('Unexpected Bitrefill MCP response');
      return decode(content[0].text);
    });
    queue = run.catch(() => {});
    return run;
  }

  return {
    name: 'bitrefill-prices', live: true,
    async fetchSnapshot(region, store = 'appstore') {
      const currency = REGIONS[region]?.currency;
      if (!currency || !['appstore', 'play'].includes(store)) throw new SupplierRefusal('Unknown store or region');
      let productId = productIds[`${store}:${region}`];
      if (!productId) {
        const search = await call('search-products', {
          query: store === 'play' ? 'Google Play' : 'Apple', country: region,
          intent: 'Check subscription store credit prices for Tessera', product_type: 'giftcard', per_page: 250,
        });
        if (!Array.isArray(search.products) || search.found > search.products.length) throw new Error('Incomplete Bitrefill product search');
        const candidates = search.products.filter(product => product.type === 'giftcards' &&
          product.countries?.length === 1 && product.countries[0] === region &&
          product.currency === currency && product.in_stock === true && matchesStore(product.name, store));
        if (candidates.length !== 1 || !candidates[0].slug) throw new SupplierRefusal('No unambiguous Bitrefill store product in stock');
        productId = candidates[0].slug;
      }
      const product = await call('get-product-details', { product_id: productId, currency: 'USD' });
      if (product.id !== productId || product.country_code !== region || product.currency !== currency ||
          product.in_stock !== true || !matchesStore(product.name, store)) throw new SupplierRefusal('Bitrefill product is unavailable or mismatched');
      const packages = [];
      for (const item of product.packages || []) {
        const value = Number(item.package_value);
        const costUsd = Number(item.payment_price);
        if (item.package_currency !== currency || item.payment_currency !== 'USD' ||
            !Number.isFinite(value) || value <= 0 || !Number.isFinite(costUsd) || costUsd <= 0) continue;
        packages.push({ id: String(item.package_value), productId, value, costUsd });
      }
      if (!packages.length) throw new SupplierRefusal('Bitrefill has no verified fixed USD prices for this product');
      return { region, store, currency, productId, packages, fetchedAt: now(), source: `bitrefill-mcp:${productId}`, live: true };
    },
    async purchase() { throw new Error('Bitrefill live pricing mode has purchases disabled'); },
  };
}
