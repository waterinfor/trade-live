// Offline only. Never imports workers, order adapters, or account configuration.
import {readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import assert from 'node:assert/strict';
import {signalSide,dualMaSide,btcStrategy,hourlyStrategies} from '../../resident/signal.mjs';
import {liveConfig} from '../../sol-live/signal.mjs';
const dir=new URL('../../data/stops-1218/',import.meta.url);
const end=1797591600,day=86400;
const fmt=t=>new Date((t+28800)*1000).toISOString().slice(0,16).replace('T',' ');
const fixed={BTC:.001,ZEC:.2,SOL:.5};
const grid=[0,...Array.from({length:24},(_,i)=>(i+1)/4),...Array.from({length:28},(_,i)=>6.5+i/2),25,30];
const round=n=>typeof n==='number'?+n.toFixed(6):n;
function save(name,rows){
 const keys=Object.keys(rows[0]);
 const csv=[keys.join(','),...rows.map(r=>keys.map(k=>round(r[k])).join(','))].join('\r\n');
 writeFileSync(new URL(name+'.csv',dir),'\ufeff'+csv+'\r\n');
}
function load(prefix){
 const files=readdirSync(dir).filter(f=>f.startsWith(prefix)&&f.endsWith('.json.gz')).sort();
 return files.flatMap(f=>JSON.parse(gunzipSync(readFileSync(new URL(f,dir)))));
}
function candles(coin,step){
 const tf=step===900?'15m':'1h';
 const read=pre=>load(pre+coin+'-'+tf).sort((a,b)=>a.t-b.t).map(({t,o,h,l,c})=>({t,o:+o,h:+h,l:+l,close:+c}));
 const trade=read(''),mark=read('mark_');
 assert.equal(trade.length,(step===900?99:400)*day/step,coin+' '+tf);
 assert.equal(mark.length,trade.length);
 return trade.map((x,i)=>{
  const m=mark[i];
  for(const r of [x,m]){
   assert.equal(r.t,end-(trade.length-i)*step);
   assert.ok(r.l>0&&r.l<=Math.min(r.o,r.close)&&r.h>=Math.max(r.o,r.close)&&Number.isFinite(r.h));
  }
  return {...x,m};
 });
}
function dataset(coin){
 const btc=coin==='BTC',step=btc?900:3600,warm=btc?800:coin==='ZEC'?300:2000;
 const short=candles(coin,900),strategy=btc?short:candles(coin,3600);
 const rates=new Map();
 for(const {t,r} of load(coin+'-rates-')){
  const time=Math.round(t/3600)*3600;
  assert.ok(Math.abs(time-t)<180 && Number.isFinite(+r));
  if(rates.has(time))assert.equal(rates.get(time),+r);
  rates.set(time,+r);
 }
 const longest=btc?90:180;
 if(!btc){
  const archived=JSON.parse(readFileSync(new URL('../review1218/'+coin+'full.json',dir)));
  for(const {t,r} of archived){
   if(t<end-longest*day)continue;
   if(rates.has(t))assert.equal(rates.get(t),+r);
   else rates.set(t,+r);
  }
 }
 let missing=[];
 for(let t=end-longest*day;t<end;t+=3600)if(t%28800===0&&!rates.has(t))missing.push(t);
 console.log(coin,'rates',rates.size,'missing',missing.length,missing.slice(0,6));
 assert.equal(missing.length,0);
 const signals=new Map();
 for(let i=strategy.length-longest*day/step;i<strategy.length;i++){
  const w=strategy.slice(i-warm-1,i);
  assert.equal(w.length,warm+1);
  const cs=w.map(r=>r.close);
  const config=btc?btcStrategy:coin==='ZEC'?hourlyStrategies.ZEC:liveConfig;
  const get=side=>dualMaSide(cs,side,warm,config);
  const targets=[get(-1),get(0),get(1)];
  if(coin!=='SOL'&&i%89===0)for(const side of [-1,0,1])
   assert.equal(targets[side+1],signalSide(btc?'btc15':'zec1h',w,side));
  signals.set(strategy[i].t,targets);
 }
 if(!btc){
  for(let i=0;i<short.length;i+=4){
   const h=strategy.at((i-short.length)/4);
   assert.equal(h.t,short[i].t);
   assert.equal(h.close,short[i+3].close);
  }
 }
 return {coin,step,short,strategy,rates,signals,longest};
}
function stopPrice(s,trigger,bar,slip){
 const gap=s*(bar.m.o-trigger)<=0;
 const ref=gap?(s>0?Math.min(bar.o,trigger):Math.max(bar.o,trigger)):trigger;
 // A mark trigger is not a trade. Never assume a better pre-slippage fill than traded.
 const feasible=s>0?Math.min(ref,bar.h):Math.max(ref,bar.l);
 return feasible*(1-s*slip);
}
function run(data,days,offset,stopPct,opts={}){
 const {coin,short,strategy,rates,signals}=data;
 const {slip=.0003,stopSlip=.0003,fee=.00075,units=0,hourly=false,freeze=false}=opts;
 const start=end-(offset+days)*day,finish=end-offset*day;
 const sample=hourly?3600:900,series=hourly?strategy:short;
 const first=series.length-(offset+days)*day/sample;
 assert(first>0&&series[first].t===start);
 let side=0,blocked=0,qty=0,px=0,entry=0,before=0,cash=0,fees=0,fund=0,peak=100,dd=0,ddAbs=0,min=0,mae=0;
 const trades=[],curve=[];
 function equity(mark){
  const net=cash+qty*(mark-px);
  min=Math.min(min,net);
  peak=Math.max(peak,100+net);
  ddAbs=Math.max(ddAbs,peak-100-net);
  dd=Math.max(dd,(peak-100-net)/peak*100);
  return net;
 }
 function close(t,price,why){
  const cost=fee*price*Math.abs(qty);
  cash+=qty*(price-px)-cost;fees+=cost;
  trades.push({coin,stopPct,entry:fmt(entry),exit:fmt(t),side,px,price,why,net:cash-before,mae,entrySec:entry,exitSec:t});
  side=0;qty=0;equity(price);
 }
 for(let i=first;i<series.length&&series[i].t<finish;i++){
  const {t,o,m}=series[i];
  if(signals.has(t)){
   const choices=signals.get(t);
   let next=choices[side+1];
   if(blocked&&freeze){
    const original=choices[blocked+1];
    if(original===blocked)next=0;
    else{blocked=0;next=original;}
   }
   if(next!==side){
    if(side)close(t,o*(1-side*slip),'strategy');
    if(next){
     before=cash;side=next;entry=t;px=o*(1+side*slip);qty=side*(units||100/px);
     const cost=Math.abs(qty)*px*fee;cash-=cost;fees+=cost;mae=0;
    }
   }
  }
  if(side){
   const adverse=side>0?m.l:m.h;
   const trigger=px*(1-side*stopPct/100);
   const hit=stopPct>0 && side*(adverse-trigger)<=0;
   if(hit){
    mae=Math.max(mae,stopPct);
    if(freeze)blocked=side;
    close(t,stopPrice(side,trigger,series[i],stopSlip),'stop');
   }else mae=Math.max(mae,100*side*(1-adverse/px));
  }
  const rate=rates.get(t+sample);
  if(qty&&rate!==undefined){const f=-qty*m.close*rate;cash+=f;fund+=f;}
  if(t+sample===finish&&side)close(finish,series[i].close*(1-side*slip),'end');
  curve.push(equity(m.close));
 }
 assert.ok(!side && curve.length===days*day/sample);
 assert.ok(Math.abs(cash-trades.reduce((s,t)=>s+t.net,0))<1e-7);
 const stops=trades.filter(x=>x.why==='stop').length;
 const worst=Math.min(0,...trades.map(x=>x.net));
 const summary={coin,days,offset,stopPct,net:cash,dd,ddAbs,trades:trades.length,stops,worst,fees,fund,min};
 return {summary,trades,curve};
}
// Individual outage counterfactuals overlap and must never be summed as a portfolio.
function delayedExits(data,baseline,pct){
 const sample=data.short,losses=[];
 let hits=0,extra=0,better=0,worse=0;
 for(const t of baseline.trades){
  const finish=t.exitSec+14400;
  if(t.why!=='strategy'||finish>=end)continue;
  const s=t.side,trigger=t.px*(1-s*pct/100);
  let charge=0,actual,normal,at;
  for(let i=(t.entrySec-sample[0].t)/900;i<sample.length;i++){
   const {m,o,t:time}=sample[i];
   const net=px=>100*(s*(px/t.px-1)-.00075*(1+px/t.px))+charge;
   if(time===finish){
    normal=net(o*(1-s*.0003));
    if(actual===undefined)actual=normal;
    break;
   }
   if(pct&&actual===undefined&&s*((s>0?m.l:m.h)-trigger)<=0){
    actual=net(stopPrice(s,trigger,sample[i],.003));at=time;hits++;
    if(at>=t.exitSec)extra++;
   }
   charge-=s*100/t.px*m.close*(data.rates.get(time+900)??0);
  }
  assert.ok(Number.isFinite(normal)&&Number.isFinite(actual));
  if(actual>normal)better++;
  if(actual<normal)worse++;
  losses.push(actual);
 }
 return {coin:data.coin,stopPct:pct,n:losses.length,hits,extra,better,worse,worst:Math.min(...losses)};
}
const all=[],trades=[],selection={},curves={},outages=[];
for(const coin of process.argv.length>2?process.argv.slice(2):['BTC','ZEC','SOL']){
 const d=dataset(coin);
 const training=run(d,60,30,0);
 const sorted=training.trades.map(t=>t.mae).sort((a,b)=>a-b);
 const p95=sorted[Math.ceil(sorted.length*.95)-1];
 const pick=Math.ceil(p95);
 assert.ok(pick);
 selection[coin]={p95,pick,n:sorted.length};console.log(coin,selection[coin]);
 const baseline=run(d,90,0,0);
 for(const stop of grid)outages.push(delayedExits(d,baseline,stop));
 for(const [days,offset] of [[90,0],[60,30],[30,0],[30,30],[30,60],...(coin==='BTC'?[]:[[90,90],[180,0]])]){
  for(const stop of grid){
   const opts={hourly:days>90||offset===90};
   const base=run(d,days,offset,stop,opts);
   const stress=run(d,days,offset,stop,{...opts,slip:.0008,stopSlip:.003}).summary;
   const fixedRun=run(d,days,offset,stop,{...opts,units:fixed[coin]});
   const wait=run(d,days,offset,stop,{...opts,freeze:true}).summary;
   all.push({...base.summary,stressNet:stress.net,stressDD:stress.dd,actualNet:fixedRun.summary.net,
     actualDD:fixedRun.summary.ddAbs,actualWorst:fixedRun.summary.worst,waitNet:wait.net,waitDD:wait.dd});
   if(days===90 && offset===0){
    if(stop===0||stop===pick||stop===pick-.5||(coin==='ZEC'&&stop===5.5))trades.push(...base.trades);
    curves[coin+'-'+stop]=fixedRun.curve;
   }
  }
 }
}
save('grid',all);save('trades',trades);
save('outages',outages);
writeFileSync(new URL('outages.json',dir),JSON.stringify(outages));
writeFileSync(new URL('selection.json',dir),JSON.stringify(selection,null,2));
writeFileSync(new URL('grid.json',dir),JSON.stringify(all));
writeFileSync(new URL('curves.json',dir),JSON.stringify(curves));
