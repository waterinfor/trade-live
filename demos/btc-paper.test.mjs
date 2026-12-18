import assert from 'node:assert/strict';
import test from 'node:test';
import { TradeDatabase } from './database.mjs';
import { tickBtc } from './btc15-paper.mjs';
import { candleFeed } from './paper-fixture.mjs';

test('BTC 6h uses only complete UTC blocks and has an independent five-contract position', async () => {
  const store = new TradeDatabase(':memory:');
  try {
    const hour = 3600000;
    const start = Date.UTC(2026,0,1);
    const rows = Array.from({length:4812}, (_,i) => {
      const close = i < 4805 ? 100 : i === 4805 ? 120 : 70;
      return { time:start+i*hour,open:close,high:close,low:close,close,volume:1,closed:true };
    });
    await store.append({provider:'fake',symbol:'BTC/USDT',timeframe:'1h'},rows,[[start,start+4812*hour-1]]);
    let now = start+4811*hour;
    const provider = {id:'fake', getCandles:candleFeed(rows), getQuote:() => ({bid:119,ask:121,time:now})};
    const run = () => tickBtc('btc6h',store,provider,() => now);
    await run();
    await run();
    const latest = () => store.db.prepare('SELECT bar_time,close FROM btc6h_decisions ORDER BY bar_time DESC LIMIT 1').get();
    assert.equal(latest().bar_time,start+4800*hour);
    assert.equal(latest().close,120);
    const fills = () => store.db.prepare('SELECT * FROM btc6h_fills ORDER BY bar_time,leg').all();
    assert.deepEqual(fills().map(f=>f.quantity_btc),[0.0005]);
    assert.equal(fills()[0].price,121*1.0003);
    assert.equal(fills()[0].fee_usdt,0.0005*fills()[0].price*0.0005);
    now += hour;
    await run();
    assert.equal(latest().close,70);
    assert.deepEqual(fills().map(f=>f.quantity_btc),[0.0005,-0.0005,-0.0005]);
    assert.equal(store.db.prepare('SELECT count(*) n FROM btc15_decisions').get().n,0);
  } finally { store.db.close(); }
});
