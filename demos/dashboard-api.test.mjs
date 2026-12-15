import assert from 'node:assert/strict';
import test from 'node:test';
import { contractPage } from './market-sources.mjs';
import { gateOverview } from './gate-readonly.mjs';

test('contract pagination uses the entire sorted snapshot for search and clamps the last page', () => {
  const rows = ['BTC/USDT', 'ETH/USDT', 'WBTC/USDT'].map(symbol => ({symbol}));
  const board = {rows, receivedAt: 123};
  assert.deepEqual(contractPage(board, 8, 1, 'btc/'), {
    rows: [rows[2]], receivedAt: 123, total: 3, matched: 2, page: 2, pages: 2,
  });
  assert.deepEqual(contractPage(board, 2, 2, '' ).rows, [rows[2]]);
  assert.deepEqual(contractPage(board, 3, 20, 'ZEC'), {
    rows: [], receivedAt: 123, total: 3, matched: 0, page: 1, pages: 1,
  });
  assert.equal(board.rows.length, 3);
});

test('paper account header requests only the private balance; full view also requests trading history', async () => {
  const paths = [];
  const client = {
    maskedKey: 'test',
    publicGet: () => ({order_size_min: '1', quanto_multiplier: '0.01', mark_price: '10'}),
    signedCall(method, path) {
      assert.equal(method, 'GET');
      paths.push(path);
      return path.endsWith('/accounts') ? {available: '1'} : [];
    },
  };
  const summary = await gateOverview(client, null, 'BTC', new URLSearchParams('scope=summary'));
  assert.deepEqual(paths, ['/api/v4/futures/usdt/accounts']);
  assert.equal(summary.specifications.length, 5);
  assert.equal(summary.balance.data.available, '1');
  assert.equal(summary.orders, undefined);
  paths.length = 0;
  const full = await gateOverview(client, null, 'BTC', new URLSearchParams());
  assert.deepEqual(paths.sort(), [
    '/api/v4/account/main_keys',
    '/api/v4/futures/usdt/accounts',
    '/api/v4/futures/usdt/my_trades_timerange',
    '/api/v4/futures/usdt/orders',
    '/api/v4/futures/usdt/orders_timerange',
    '/api/v4/futures/usdt/positions',
  ]);
  assert.deepEqual(full.orders.data.rows, []);
  assert.deepEqual(full.fills.data.rows, []);
});
