import assert from 'node:assert/strict';
import test from 'node:test';
import { TradeDatabase } from './database.mjs';
import { tickZec } from './zec1h-paper.mjs';

test('sizes ZEC in whole contracts, holds, then reverses once; BTC ledger stays separate', async () => {
  const store = new TradeDatabase(':memory:');
  try {
    const hour = 3_600_000, start = Date.UTC(2025,0,1);
    const rows = Array.from({length:303},(_,i) => {
      const close = i < 300 ? 100 : i === 302 ? 75 : 120;
      return { time:start+i*hour,open:close,high:close,low:close,close,volume:1,closed:true };
    });
    await store.append({provider:'fake',symbol:'ZEC/USDT',timeframe:'1h'},rows,[[start,start+303*hour-1]]);
    let now = start+301*hour+1000, btcPrice = 47000;
    const provider = { id:'fake', getQuote(symbol) {
      const price = symbol === 'BTC/USDT' ? btcPrice : 120;
      return { bid:price-0.1,ask:price+0.1,time:now };
    }};
    const client = { publicGet: () => ({quanto_multiplier:'0.01',order_size_min:1,order_size_max:900000}) };
    const run = () => tickZec(store,provider,client,() => now);
    const fills = () => store.db.prepare('SELECT * FROM zec1h_fills ORDER BY bar_time,leg').all();
    await Promise.all([run(),run()]);
    assert.equal(fills().length,1);
    assert.equal(fills()[0].quantity_zec,0.05);
    assert.equal(fills()[0].fee_usdt,0.05 * fills()[0].price * 0.0005);
    btcPrice = 50000;
    now += hour;
    await run();
    assert.equal(fills().length,1);
    now += hour;
    await run();
    await run();
    assert.deepEqual(fills().map(f => f.quantity_zec),[0.05,-0.05,-0.05]);
    assert.equal(store.db.prepare('SELECT count(*) n FROM btc15_decisions').get().n,0);
    assert.equal(store.db.prepare('SELECT count(*) n FROM btc15_fills').get().n,0);
  } finally { store.db.close(); }
});
