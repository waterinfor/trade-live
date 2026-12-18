// Offline BTC paper comparison. Times are UTC close timestamps (seconds).
import {readFileSync, readdirSync,writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import assert from 'node:assert/strict';
import {btcStrategy,dualMaSide} from '../resident/signal.mjs';
import {FUTURES_COSTS as costs} from '../demos/futures-optimizer.mjs';
const dir=new URL('../data/replay180/',import.meta.url);
const read=f=>readFileSync(new URL(f,dir));
const snap=JSON.parse(gunzipSync(readFileSync(new URL('../demos/paper180.json.gz',import.meta.url))));
const end=snap.end/1000,day=86400,start=end-180*day,prior=start-180*day;
const prices=new Map(),long=new Map();
for(const f of readdirSync(dir).filter(f=>/^202[56]\d\d\.gz$/.test(f))){
  for(const row of gunzipSync(read(f)).toString().trim().split('\n')){
    const [t,,c]=row.split(',');
    if((+t+60)%900===0) prices.set(+t+60,+c);
    if(+t===Date.parse('2026-05-27T11:42Z')/1000 && !process.env.NEXT)
      prices.set(+t+180,+c); // trading gap in prior window only
    if(+t===Date.parse('2026-05-27T11:55Z')/1000 && process.env.NEXT)
      prices.set(+t-600,+c); // sensitivity check only
  }
}
for(const [t,c] of snap.assets.BTC.points)prices.set(t/1000,c);
for(const tf of ['4h','8h','1d']){
  const m=new Map();
  for(const pre of tf==='1d'?['btc']:['prior','btc'])
    for(const [t,c] of JSON.parse(read(pre+'-'+tf+'.json')))m.set(t,c);
  long.set({'4h':240,'8h':480,'1d':1440}[tf],m);
}
const gap=Date.parse('2026-05-19T04:00Z')/1000;
const hourly=new Map(JSON.parse(read('prior-hour.json')).BTC.map(([t,,c])=>[t+3600,c]));
for(const min of [120,360])long.set(min,hourly);
prices.set(gap,long.get(240).get(gap));
for(let t=prior;t<=end;t+=900)assert(prices.get(t)>0,'missing '+new Date(t*1000));
const fmt=t=>new Date((t+28800)*1000).toISOString().slice(0,16);
function run(min,first,last,fast=80,slow=100,carry=false){
  const step=min*60,config={...btcStrategy,entryPeriod:fast,trendPeriod:slow};
  const pos={1:0,'-1':0},gross={1:0,'-1':0};
  let held=0,fees=0,slip=0,rounds=0,wins=0,net=0,peak=0,dd=0,entry=0,initial=0;
  const curve=new Map(),events=[],closes=[];
  const from=Math.floor(first/step)*step;
  for(let t=from-(carry?980:800)*step;t<=from;t+=step){
    const c=long.get(min)?.get(t)??prices.get(t);
    assert(c>0,'missing warmup '+min+' '+fmt(t));
    closes.push(c);
    if(closes.length>801)closes.shift();
    if(carry&&closes.length===801)held=dualMaSide(closes,held,800,config);
  }
  initial=held;
  curve.set(first,0);
  for(let t=first+900;t<=last;t+=900){
    const c=prices.get(t);
    const move=held*.001*(c-prices.get(t-900));
    net+=move;
    if(held){gross[held]+=move;pos[held]+=move;}
    if(t%step===0){
    closes.shift();closes.push(min===1440 ? long.get(min).get(t) : c);
      const next=dualMaSide(closes,held,800,config);
      if(held!==next){
        const px=c*(1+Math.sign(next-held)*costs.slippage);
        const fee=.001*px*costs.feeRate,loss=.001*c*costs.slippage;
        const leg=side=>{pos[side]-=fee+loss;net-=fee+loss;fees+=fee;slip+=loss;};
        if(held){leg(held);rounds++;if(net>entry)wins++;}
        if(next){entry=net;leg(next);}
        events.push([fmt(t),c,held,next,net]);
        held=next;
      }
    }
    peak=Math.max(peak,net);dd=Math.max(dd,peak-net);
    curve.set(t,net);
  }
  const delta=(a,b)=>curve.get(b)-curve.get(a);
  const months=Array.from({length:6},(_,i)=>delta(first+30*i*day,first+30*(i+1)*day));
  return {stats:{min,fast,slow,net,dd,rounds,wins,fees,slip,gross:gross[1]+gross[-1],long:pos[1],short:pos[-1],initial,held,months},events,delta,curve};
}
const pts=snap.assets.BTC.points;
const hi=pts.reduce((a,b)=>a[1]>b[1]?a:b)[0]/1000;
const lo=pts.reduce((a,b)=>a[1]<b[1]?a:b)[0]/1000;
const rows=[],trades={},curves={};
for(const [min,fast,slow] of [[15,80,100],[30,80,100],[60,80,100],[120,80,100],[240,80,100],[360,80,100],[480,80,100],[1440,80,100],[30,40,50],[60,20,25]]){
  const r=run(min,start,end,fast,slow);
  if(min===15){
    const base=snap.assets.BTC;
    assert(Math.abs(r.stats.net-base.stats.net)<1e-7);
    assert.deepEqual(r.events.map(([t,,a,b])=>[t,a,b]),base.events.map(e=>[fmt(e.time/1000),e.from/10,e.to/10]));
  }
  const previous=run(min,prior,start,fast,slow);
  const key=min+'-'+fast;
  curves[key]=Array.from(r.curve.values());trades[key]=r.events;
  rows.push({...r.stats,up:r.delta(start,hi),down:r.delta(hi,lo),bounce:r.delta(lo,end),
    prior:previous.stats.net,priorDD:previous.stats.dd,carry:run(min,start,end,fast,slow,true).stats.net});
}
const report={rows,trades,curves,prices:pts.map(p=>p[1]),start,end};
if(!process.env.NEXT)writeFileSync(new URL('periods.json',dir),JSON.stringify(report));
for(const r of rows)console.log(JSON.stringify(r,(_,v)=>typeof v==='number'?+v.toFixed(3):v));
console.log(trades['1440-80']);
// Independent daily bars, non-overlapping 180-day blocks ending at the last UTC close.
const daily=[...long.get(1440)];
for(let stop=daily.length-540;stop<=daily.length;stop+=180){
  let side=0,net=0,n=0;
  for(let i=stop-180;i<stop;i++){
    const price=daily[i][1];
    net+=side*.001*(price-daily[i-1][1]);
    const next=dualMaSide(daily.slice(i-800,i+1).map(v=>v[1]),side,800,btcStrategy);
    if(side!==next){
      const fill=price*(1+Math.sign(next-side)*costs.slippage);
      net-=Math.abs(next-side)*.001*(price*costs.slippage+fill*costs.feeRate);
      if(side)n++;
      side=next;
    }
  }
  console.log(fmt(daily[stop-1][0]),net,n);
}
