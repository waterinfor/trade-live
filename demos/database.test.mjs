import assert from 'node:assert/strict';
import test from 'node:test';
import { TradeDatabase } from './database.mjs';
import { loadCandles } from '../TickWire/dist/index.js';

test('cached range works offline and candle/coverage writes roll back together', async () => {
  const store = new TradeDatabase(':memory:');
  try {
    const key = { provider:'test',symbol:'BTC/USD',timeframe:'1m' };
    const bar = { time:60_000,open:2,high:3,low:1,close:2,volume:4,closed:true };
    await store.append(key,[bar],[[60_000,119_999]]);
    await store.append(key,[{ ...bar, close:3 }],[]);
    await assert.rejects(store.append(key,[{ ...bar,close:4 }],[[180_000,120_000]]));
    const candles = await loadCandles({ provider:{ id:'test',getCandles() { throw Error('unexpected network request'); } },
      instrument:key.symbol,timeframe:key.timeframe,from:60_000,to:119_999,store });
    assert.deepEqual(candles,[{ ...bar,close:3 }]);
  } finally { store.db.close(); }
});

test('report history preserves rows and version-specific current report', () => {
  const store = new TradeDatabase(':memory:');
  try {
    const old = { generatedAt:'2026-01-01T00:00:00Z', matrix:[{ symbol:'BTC/USD',timeframe:'1h' }] };
    const current = { ...old,generatedAt:'2026-02-01T00:00:00Z',version:2 };
    store.saveReport(current);
    store.saveReport(old);
    store.saveReport(old);
    assert.deepEqual(store.getReport(),current);
    assert.deepEqual(store.getReport(old.generatedAt),old);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM reports').get().n,2);
  } finally { store.db.close(); }
});
