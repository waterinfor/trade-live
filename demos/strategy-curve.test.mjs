import test from 'node:test';
import assert from 'node:assert/strict';
import { ema, sma } from '../TickWire/dist/index.js';
import { strategyCurve } from './strategy-curve.mjs';

const hour = 3600000;
const from = 6000*hour;
const value = t => 700 + Math.sin(t/hour);
async function load({from,to,timeframe}) {
  const step = timeframe === '15m' ? hour/4 : hour;
  return Array.from({length:1+(to-from)/step},(_,i) => {
    const time = from + i*step;
    return {time,close:value(time+step),closed:true};
  });
}

for (const [base,strategy,step,warmup,average,a,b] of [
  ['BTC','btc15',hour/4,800,ema,80,100],
  ['BTC','btc6h',6*hour,800,ema,80,100],
  ['ZEC','zec1h',hour,300,ema,25,30],
  ['ETH','eth1h',hour,2400,ema,80,300],
  ['SOL','sol1h',hour,300,sma,30,300],
  ['XRP','xrp1h',hour,300,sma,30,60],
]) {
  test(strategy+' uses closed bars and strategy warmup at both ends',async () => {
    const result = await strategyCurve(null,null,base,from,from+step*3,strategy,load);
    assert.equal(result.step,step);
    assert.equal(result.points.length,4);
    for (const [t,c,entry,trend] of result.points) {
      const closes = Array.from({length:warmup+1},(_,i) => value(t-(warmup-i)*step));
      assert.equal(c,value(t));
      assert.equal(entry,average(closes,a).at(-1));
      assert.equal(trend,average(closes,b).at(-1));
    }
  });
}
