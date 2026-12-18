import assert from 'node:assert/strict';
import test from 'node:test';
import { TradeDatabase } from './database.mjs';
import { tickZec, tickHourly } from './zec1h-paper.mjs';
import { tickLive } from '../resident/signal.mjs';
import { candleFeed } from './paper-fixture.mjs';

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
    const provider = { id:'fake', getCandles:candleFeed(rows), getQuote(symbol) {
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

test('migrates a shifted close, replays its breakout once and leaves historical fills intact', async t => {
  const store=new TradeDatabase(':memory:');
  t.after(()=>store.db.close());
  const hour=3600000, start=Date.UTC(2026,0,1), old=start+300*hour;
  const rows=Array.from({length:302},(_,i)=>{
    const close=i<300 ? 100 : i===300 ? 120 : 121;
    return {time:start+i*hour,open:close,high:close,low:close,close,volume:1,closed:true};
  });
  store.db.prepare('INSERT INTO zec1h_decisions VALUES(?,?,100,0,0,10000,10000,0,NULL)').run(old,old+hour);
  await store.append({provider:'fake',symbol:'ZEC/USDT',timeframe:'1h'},
    rows.map(r=>({...r,close:100,high:100,low:100,open:100})),[[start,old+2*hour-1]]);
  const now=old+2*hour, read=candleFeed(rows), calls=[];
  const provider={id:'fake',getQuote:()=>({bid:120,ask:121,time:now}),
    getCandles(symbol,tf,q) {
      if (tf==='1m') calls.push([q.from,q.to,q.limit]);
      return read(symbol,tf,q);
    }};
  const client={publicGet:()=>({quanto_multiplier:0.01,order_size_min:1,order_size_max:100})};
  for(let i=0;i<2;i++) await tickZec(store,provider,client,()=>now);
  assert.deepEqual(calls,[[old,now-1,120]]);
  assert.deepEqual(store.db.prepare('SELECT * FROM zec1h_decisions ORDER BY bar_time').all()
    .map(r=>[r.bar_time,r.close,r.signal,r.missed_bars]),[[old,100,0,0],[old+hour,121,1,0]]);
  assert.deepEqual(store.db.prepare('SELECT bar_time FROM zec1h_fills').all().map(r=>r.bar_time),[old+hour]);
});

for (const base of ['ETH','SOL','XRP']) {
  test(base+' checks the final minute and atomically rejects a shifted or expired signal',async t=>{
    const store=new TradeDatabase(':memory:');
    t.after(()=>store.db.close());
    const id=base.toLowerCase()+'1h', hour=3600000, start=Date.UTC(2025,0,1);
    const warm=base==='ETH'?2400:300, now=start+(warm+1)*hour;
    const rows=Array.from({length:warm+1},(_,i)=>({
      time:start+i*hour,open:100,high:100,low:100,close:100,volume:1,closed:true
    }));
    const read=candleFeed(rows);
    let retries=0, expired=false;
    const provider={id:'fake',getCandles(symbol,tf,q) {
      const bars=read(symbol,tf,q);
      if (tf==='1m') {
        assert.equal(q.to,now-1);
        if (++retries<=4) bars.at(-1).close=bars.at(-1).low=99;
        else expired=true;
      }
      return bars;
    }};
    const tick=()=>tickHourly(base,store,provider,{},()=>expired?now+hour:now);
    await assert.rejects(tick(),/Aggregate mismatch/);
    assert.equal(retries,4);
    await assert.rejects(tick(),/Decision expired/);
    for(const table of ['candles','coverage',id+'_decisions',id+'_fills'])
      assert.equal(store.db.prepare('SELECT count(*) n FROM '+table).get().n,0);
    await assert.rejects(tickLive(id,store,provider),/Unsupported live/);
    await tickHourly(base,store,provider,{},()=>now);
    assert.equal(store.db.prepare('SELECT bar_time FROM '+id+'_decisions').get().bar_time,now-hour);
  });
}
