import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isolatedEnv } from './isolated-env.js';

const server = spawn(process.execPath, ['--no-warnings', 'src/index.js'], {
  env: isolatedEnv({ PORT: '8938', SUPPLIER: 'bitrefill-prices', PAYMENT_MODE: 'chain', TEST_PRICE_SCALE: '0.01', TON_NETWORK: 'testnet' }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
after(async () => {
  if (server.exitCode !== null) return;
  server.kill();
  await once(server, 'exit');
});

test('live pricing can be viewed without creating payments or using testnet price scaling', async () => {
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Pricing server did not start')), 15000);
    server.stdout.on('data', data => {
      const match = String(data).match(/Tessera API on :(\d+)/);
      if (match) { clearTimeout(timer); resolve('http://localhost:' + match[1]); }
    });
    server.once('exit', () => { clearTimeout(timer); reject(new Error('Pricing server exited')); });
  });
  const config = await fetch(address + '/api/config').then(response => response.json());
  assert.equal(config.purchasesAvailable, false);
  assert.equal(config.merchant, null);
  assert.equal(config.stars, false);
  assert.equal(config.relay, 'off');
  assert.equal(config.testScale, 1);
  const order = await fetch(address + '/api/orders', { method: 'POST' });
  assert.equal(order.status, 503);
  const mock = await fetch(address + '/api/orders/example/mock-pay', { method: 'POST' });
  assert.equal(mock.status, 404);
  const orders = await fetch(address + '/api/orders').then(response => response.json());
  assert.deepEqual(orders.orders, []);
});
