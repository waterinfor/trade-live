// Offline replay of the local Gate paper execution ledger (not cloud or live sizing).
import {readFileSync,writeFileSync} from 'node:fs';
import {gzipSync,gunzipSync} from 'node:zlib';
import assert from 'node:assert/strict';
import {btcStrategy,hourlyStrategies,signalSide} from '../resident/signal.mjs';
import {FUTURES_COSTS} from '../demos/futures-optimizer.mjs';
const input=name=>readFileSync(new URL('../data/replay180/'+name,import.meta.url));
// fresh.json consists of [open time in seconds, open, close] from Gate USDT
// futures candlesticks (6800 hourly bars per base and 9800 BTC15 bars).
const bars=JSON.parse(input('fresh.json'));
const end=bars.BTC.at(-1)[0]+3600,start=end-180*86400;
const series=Object.fromEntries(Object.entries(bars).map(([k,rows])=>
  [k,new Map(rows.map(([t,,c])=>[t+(k==='BTC15'?900:3600),c]))]));
// Gate monthly futures_usdt/candlesticks_1m archives, CSV t,v,c,h,l,o.
// Only boundary closes enter the strategy. Native 15m takes precedence.
let overlap=0,differences=0;
for(const month of ['202606','202607','202608','202609']){
  for(const line of gunzipSync(input(month+'.gz')).toString().trim().split('\n')){
    const [open,,close]=line.split(',').map(Number),t=open+60;
    if(t%900) continue;
    if(series.BTC15.has(t)){
      overlap++;
      if(series.BTC15.get(t)!==close) differences++;
    }else series.BTC15.set(t,close);
  }
}
console.log({overlap,differences});
assert(overlap>1000 && differences/overlap<0.01);
const {feeRate,slippage}=FUTURES_COSTS;
const result={start:start*1000,end:end*1000,feeRate,slippage,assets:{}};
for(const base of ['BTC','ZEC','ETH','SOL','XRP']){
  const btc=base==='BTC',step=btc?900:3600;
  const config=btc?btcStrategy:hourlyStrategies[base];
  const {average,entryPeriod,trendPeriod,buffer,lotStep}=config;
  const mult=btc?0.0001:config.multiplier;
  const warm=Math.max(300,trendPeriod*(average.name==='ema'?8:1));
  const id=btc?'btc15':base.toLowerCase()+'1h';
  const history=[],points=[],events=[];
  let held=0,entry,entryFee,realized=0,fees=0,peak=0,dd=0,net=0,wins=0,rounds=0;
  for(let t=start-warm*step;t<=end;t+=step){
    const close=series[btc?'BTC15':base].get(t);
    assert(Number.isFinite(close)&&close>0,base+' missing close '+t);
    history.push({close});
    if(history.length>warm+1)history.shift();
    if(t<start)continue;
    const cs=history.map(r=>r.close);
    points.push([t*1000,close,...[entryPeriod,trendPeriod].map(n=>+average(cs,n).at(-1).toFixed(9))]);
    // Begin flat. Trade only on closes within (start,end].
    if(t===start)continue;
    const side=signalSide(id,history,held);
    if(side!==Math.sign(held)){
      const direction=side||-Math.sign(held);
      const price=close*(1+direction*slippage);
      const ref=series.BTC.get(t);
      if(!btc)assert(ref>0);
      const lots=btc?10:+(Math.floor(0.001*ref/(price*mult*lotStep))*lotStep).toFixed(8);
      const target=side*lots;
      if(held!==target){
        const event={time:t*1000,price,from:held,to:target};
        if(held){
          const cost=Math.abs(held)*price*mult*feeRate;
          event.pnl=(price-entry)*held*mult-entryFee-cost;
          realized+=event.pnl;
          fees+=cost;
          rounds++;
          if(event.pnl>0)wins++;
        }
        if(target){
          entry=price;
          entryFee=Math.abs(target)*price*mult*feeRate;
          fees+=entryFee;
        }
        events.push(event);
        held=target;
      }
    }
    net=realized+(held?(close-entry)*held*mult-entryFee:0);
    peak=Math.max(peak,net);
    dd=Math.max(dd,peak-net);
  }
  const stats={net,fees,dd,rounds,wins,held};
  console.log(base,stats);
  result.assets[base]={points,events,stats,buffer,lines:[entryPeriod,trendPeriod].map(p=>average.name.toUpperCase()+p)};
}
writeFileSync(new URL('../demos/paper180.json.gz',import.meta.url),gzipSync(JSON.stringify(result)));
