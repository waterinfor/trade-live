import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate, evaluateBias, wilderATR } from './bias-backtest.mjs';

test('Wilder ATR includes gaps and seeds with the mean true range', () => {
  const rows = [[10,10,10],[15,13,14],[13,11,12],[13,11,12]]
    .map(([high,low,close])=>({high,low,close}));
  assert.deepEqual(wilderATR(rows,2),[undefined,undefined,4,3]);
});

for (const side of [1,-1]) {
  test('ATR trail stays tight on volatility spike and holds entry rule, side '+side, () => {
    const bars = [0,2,6.25,5,4,3,8].map((n,i)=>({
      open:i===5?100+3*side:100, close:100+n*side,
      upper:101,lower:99,trend:100,atr:i===1?2:i===2?1:10,
    }));
    const result=simulate(bars,1,bars.length,1,i=>({atr:true,trigger:i===2?3:100,retreat:2}));
    assert.equal(result.exits,1);
    assert.equal(result.trades,1);
    assert.ok(result.net>2.8 && result.net<3);
    // A six-point move falls short of the six-point threshold after entry slippage.
    bars[2].close=100+6*side;
    assert.equal(simulate(bars,1,bars.length,1,{atr:true,trigger:3,retreat:2}).exits,0);
    bars[2].close=100+6.25*side;
    bars[1].atr=5;
    assert.equal(simulate(bars,1,bars.length,1,{atr:true,trigger:3,retreat:2}).exits,0);
  });
}

test('rolling selection sees only prior bars, and fold P&L reconciles to portfolio', () => {
  const rows=Array.from({length:1021},(_,i)=>{
    const close=100+8*Math.sin(i/9);
    return {time:i*3600000,open:close,high:close+1,low:close-1,close};
  });
  const db={prepare:()=>({all:()=>rows.slice().reverse()})};
  const run=()=>evaluateBias(db,'ZEC',new URLSearchParams('mode=rolling&days=30&train=15&stride=5'));
  const a=run();
  assert.equal(a.folds.length,3);
  for (const name of ['original','bias','atr']) {
    const net=a.folds.reduce((sum,f)=>sum+f[name+'Pnl'],0);
    assert.ok(Math.abs(net-a.results[name].net)<1e-9);
  }
  for (const r of rows.slice(-120)) Object.assign(r,{open:100,close:100,high:101,low:99});
  const b=run();
  assert.deepEqual(a.folds.map(f=>[f.atr,f.bias]),b.folds.map(f=>[f.atr,f.bias]));
  assert.deepEqual(a.folds.slice(0,-1),b.folds.slice(0,-1));
  assert.notEqual(a.results.original.net,b.results.original.net);
});

const rule = {trigger:5,retreat:2};
for (const side of [1,-1]) {
  test('trailing exit on next open, await a new cross, side '+side, () => {
    const bars = [0,2,8,6,5,8,7].map((n,i) => ({
      open:i===4 ? 100+4*side : 100, close:100+side*n,
      trend:100,upper:101,lower:99,bias:n*side,
    }));
    const result = simulate(bars,1,bars.length,1,rule);
    assert.equal(result.exits,1);
    assert.equal(result.trades,1);
    const entry = 100*(1+side*0.0003);
    const exit = bars[4].open*(1-side*0.0003);
    assert.ok(Math.abs(result.net-(side*(exit-entry)-0.0005*(entry+exit)))<1e-10);
    assert.equal(simulate(bars,1,bars.length,1).exits,0);
    bars[2].open = 100+side*9;
    assert.equal(simulate(bars,1,bars.length,1,rule).exits,0);
  });
}

test('validation data does not change rankings and gaps are rejected', () => {
  const rows = Array.from({length:541},(_,i) => ({
    open:100,close:100+6*Math.sin(i/6),time:i*3600000,
  }));
  const db = {prepare:()=>({all:()=>rows.slice().reverse()})};
  const run = () => evaluateBias(db,'ZEC',new URLSearchParams('days=10'));
  const first = run();
  for (const row of rows.slice(-72)) row.close = 100;
  const second = run();
  assert.deepEqual(first.grid,second.grid);
  assert.notDeepEqual(first.periods[1],second.periods[1]);
  rows[200].time++;
  assert.throws(run,/连续历史数据不足/);
});
