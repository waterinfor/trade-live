import test from 'node:test';
import assert from 'node:assert/strict';
import { book, advance, net, signal, forwardBars, sourceHistory } from './zec-forward.mjs';
import { TradeDatabase } from './database.mjs';
import { candleFeed } from './paper-fixture.mjs';
import { trainZec } from './bias-backtest.mjs';
const rule={trigger:7,retreat:0.5};
const next={trigger:12,retreat:3};
const quote={bid:619,ask:620};
test('forward reads the verified paper history in preference to shifted legacy prices',async t=>{
  const store=new TradeDatabase(':memory:');
  t.after(()=>store.db.close());
  for (const [provider,close] of [['gateio-futures',123],['gateio-futures:paper-v1',124]]) {
    const candle={time:0,open:close,high:close,low:close,close,volume:42,closed:true};
    await store.append({provider,symbol:'ZEC/USDT',timeframe:'1h'},[candle],[[0,3599999]]);
    assert.equal(sourceHistory(store.db,0).at(-1).close,close);
  }
});
test('forward training ends at the verified close and extends by complete hourly bars',async t=>{
  const store=new TradeDatabase(':memory:');
  t.after(()=>store.db.close());
  const h=3600000;
  const rows=Array.from({length:1263},(_,i)=>({
    time:i*h,open:i+1,close:i+1,high:i+1,low:i+1,volume:1,closed:true
  }));
  const read=candleFeed(rows), minutes=[];
  const provider={id:'fake',getCandles(symbol,tf,q){
    if (tf==='1m') minutes.push([q.from,q.to]);
    return read(symbol,tf,q);
  }};
  assert.equal((await forwardBars(store,provider,1260*h,1260*h)).at(-1).close,1261);
  const next=await forwardBars(store,provider,1261*h,1262*h);
  assert.equal(next.length,1262);
  assert.equal(next.at(-1).close,1263);
  assert.deepEqual(minutes,[[1260*h,1261*h-1],[1261*h,1263*h-1]]);
});
test('paper take uses original rule and stays flat until a fresh cross',()=>{
  const s=book(-1,722,rule);
  advance(s,-1,{close:610,bias:-8},quote,next);
  assert.equal(s.peak,8);
  const fills=advance(s,-1,{close:619,bias:-7.4},quote,next);
  assert.equal(fills[0].action,'take');
  assert.equal(s.side,0);
  assert.equal(s.takes,1);
  assert.ok(net(s,620)>5 && net(s,620)<5.1);
  const rows=Array.from({length:301},(_,i)=>({close:i<299?650:615}));
  assert.equal(signal(rows,s.side).target,0);
  rows[299].close=650;
  const bar=signal(rows,s.side);
  assert.equal(bar.target,-1);
  advance(s,bar.target,bar,quote,next);
  assert.equal(s.rule,next);
});
test('original and dynamic books both close before reversing; no false take at loss',()=>{
  for (const active of [undefined,rule]) {
    const s=book(-1,600,active);
    s.peak=9;
    advance(s,-1,{close:620,bias:-6},quote,rule);
    assert.equal(s.side,-1);
    assert.deepEqual(advance(s,1,{close:620,bias:1},quote,rule).map(f=>f.action),['close','open']);
    assert.equal(s.side,1);
    assert.equal(s.takes,0);
    assert.ok(s.dd>0);
  }
});
test('exactly 40 days and 94 candidates, reject missing bar',()=>{
  const rows=Array.from({length:1261},(_,i)=>({time:i*3600000,open:600,close:600+40*Math.sin(i/14)}));
  const r=trainZec(rows);
  assert.equal(r.count,94);
  assert.equal(r.to-r.from,40*86400000);
  rows[900].time++;
  assert.throws(()=>trainZec(rows));
});
