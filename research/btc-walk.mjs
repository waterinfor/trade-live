// Gate BTC_USDT, closed bars only. Offline, no account or order client.
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
import assert from 'node:assert/strict';
import {dualMaTarget,FUTURES_COSTS} from '../demos/futures-optimizer.mjs';
import {ema,sma} from '../TickWire/dist/index.js';
const root=new URL('../data/btc-walk/',import.meta.url);
const file=name=>new URL(name,root);
const read=name=>readFileSync(file(name));
const gz=name=>gunzipSync(read(name)).toString().trim().split('\n');
const names=readdirSync(root);
const D=86400,H=3600,end=1797591600,first=end-360*D,origin=first-360*D;
const time=t=>new Date((t+8*H)*1000).toISOString().slice(0,16).replace('T',' ');
const qty=.001,capital=FUTURES_COSTS.initialCash;
const fixed={type:'EMA',fast:80,slow:100,bp:35};
const grid=[];
for(const type of ['EMA','SMA'])for(const fast of [10,20,30,40,60,80])
  for(const slow of [30,50,75,100,120,150,200])if(fast<slow)
    for(const bp of [0,15,25,35,50,75,100,150])grid.push({type,fast,slow,bp});
function candles(prefix,step){
  const m=new Map();
  for(const name of names.filter(n=>n.startsWith(prefix+'-')&&n.endsWith('.json')).sort())
    for(const row of JSON.parse(read(name))){
      const t=Number(row.t)+step;
      assert(t%step===0 && +row.c>0 && !m.has(t));
      m.set(t,+row.c);
    }
  return m;
}
const mark=candles('mark',8*H),rates=new Map();
for(const name of names.filter(n=>n.startsWith('fund-')&&n.endsWith('.gz')))
  for(const line of gz(name)){
    const [at,r]=line.split(',').map(Number),t=Math.round(at/(8*H))*8*H;
    assert(Math.abs(t-at)<120&&Number.isFinite(r)&&!rates.has(t));
    rates.set(t,r);
  }
let overlap=0;
for(const {t,r} of JSON.parse(read('../review1218/BTCfull.json'))){
  if(rates.has(t)){assert.equal(rates.get(t),+r);overlap++;}
  rates.set(t,+r);
}
for(const {t,r} of JSON.parse(gunzipSync(read('../stops-1218/BTC-rates-1797591600.json.gz')))){
  const stamp=Math.round(t/(8*H))*8*H;
  if(rates.has(stamp))assert.equal(rates.get(stamp),+r);
  rates.set(stamp,+r);
}
const funding=new Map();
for(let t=origin+H;t<=end;t+=H)if(t%(8*H)===0){
  assert(mark.has(t)&&rates.has(t),time(t));
  funding.set(t,mark.get(t)*rates.get(t)*qty);
}
assert.equal(funding.size,2160);
const bars=new Map([4,6,8,24].map(h=>[h,candles(h===24?'1d':h+'h',h*H)]));
const tape=new Map();
for(const f of readdirSync(file('../replay180/')).filter(n=>/^202(512|60[1-6])\.gz$/.test(n))){
  for(const line of gz('../replay180/'+f)){
    const [ts,,price]=line.split(','),t=+ts+60;
    if(t%900===0)tape.set(t,+price);
    if(+ts===Date.parse('2026-05-27T11:42Z')/1000)tape.set(+ts+180,+price);
  }
}
const gap=Date.parse('2026-05-19T04:00Z')/1000;
tape.set(gap,bars.get(4).get(gap));
const reference=JSON.parse(gunzipSync(read('../../demos/paper180.json.gz'))).assets.BTC;
for(const [t,c] of reference.points)tape.set(t/1000,c);
for(let t=first-801*900;t<=end;t+=900)assert(tape.get(t)>0,time(t));
bars.set(.25,tape);
const signame=p=>p.type+p.fast+'/'+p.slow+' '+(p.bp/100).toFixed(2)+'%';
function inputs(h){
  const step=h*H,base=h===.25?first:origin,source=bars.get(h);
  const anchor=Math.floor(base/step)*step;
  const close=[];
  for(let t=anchor-801*step;t<=end;t+=step){
    assert(source.has(t),h+' '+time(t));close.push(source.get(t));
  }
  const memo=new Map();
  function ma(type,n){
    const key=type+n;
    if(!memo.has(key)){
      const fn=type==='EMA'?ema:sma;
      const values=[];
      for(let i=801;i<close.length;i++){
        const v=fn(close.slice(i-800,i+1),n);
        values.push([v.at(-2),v.at(-1)]);
      }
      memo.set(key,values);
    }
    return memo.get(key);
  }
  const cache=new Map();
  return p=>{
    const name=signame(p);
    if(!cache.has(name)){
      const a=ma(p.type,p.fast),b=ma(p.type,p.slow),u=1+p.bp/10000,l=1-p.bp/10000;
      const sides=new Int8Array(a.length*3);
      for(let i=0;i<a.length;i++)for(let s=-1;s<=1;s++)
        sides[i*3+s+1]=dualMaTarget(s,close[i+801],close[i+800],b[i][1],a[i][1]*u,a[i][1]*l,a[i][0]*u,a[i][0]*l,true);
      cache.set(name,(t,s)=>sides[((t-anchor)/step)*3+s+1]);
    }
    return cache.get(name);
  };
}
// All candidates in a family see the same signal and settlement timestamps.
// Training drawdown is sampled at those timestamps. Test drawdown uses the 15m tape.
function history(h){
  const events=[];
  for(let t=origin+H;t<=end;t+=H){
    const signal=t%(h*H)===0;
    if(signal||funding.has(t))events.push([t,signal?bars.get(h).get(t):mark.get(t),funding.get(t)??0,signal]);
  }
  return events;
}
const {slippage,feeRate}=FUTURES_COSTS;
function fit(events,target){
  let side=0,net=0,peak=0,dd=0,prev=0,rounds=0;
  for(const [t,c,f,signal] of events){
    net+=side*(qty*(c-prev)-f);prev=c;
    const next=signal?target(t,side):side;
    if(next!==side){
      const px=c*(1+Math.sign(next-side)*slippage);
      net-=qty*Math.abs(next-side)*(px*feeRate+c*slippage);
      if(side)rounds++;
      side=next;
    }
    peak=Math.max(peak,net);dd=Math.max(dd,peak-net);
  }
  return {net,dd,rounds,score:net-.5*dd};
}
function replay(h,get,plan,offset=0,slip=slippage,rate=feeRate){
  const from=first+offset*30*D,curve=[],legs=[],folds=[];
  let pos=0,net=0,fees=0,fund=0,impact=0,gross=0,rounds=0,peak=0,dd=0,ddPct=0;
  for(let k=offset;k<12;k++){
    const a=first+k*30*D,b=a+30*D,target=get(plan[k]),before=net,count=rounds;
    for(let t=a+900;t<=b;t+=900){
      const c=tape.get(t),move=pos*qty*(c-tape.get(t-900)),pay=-pos*(funding.get(t)??0);
      net+=move+pay;gross+=move;fund+=pay;
      if(t%(h*H)===0){
        const next=target(t,pos);
        if(next!==pos){
          const price=c*(1+Math.sign(next-pos)*slip);
          const cost=qty*price*rate,loss=qty*c*slip;
          for(const size of [-pos,next].filter(Boolean)){
            fees+=cost;impact+=loss;net-=cost+loss;
            legs.push({t:time(t),action:pos?'close':'open',lots:size*10,price,fee:cost,net});
            if(pos){pos=0;rounds++;}
          }
          pos=next;
        }
      }
      peak=Math.max(peak,net);dd=Math.max(dd,peak-net);ddPct=Math.max(ddPct,100*(peak-net)/(capital+peak));
      if(t%H===0)curve.push(+net.toFixed(6));
    }
    folds.push({from:time(a),to:time(b),param:signame(plan[k]),net:net-before,rounds:rounds-count,held:pos});
  }
  assert(Math.abs(net-(gross+fund-fees-impact))<1e-7);
  assert.equal(legs.length,2*rounds+Math.abs(pos));
  assert.equal(curve.length,(end-from)/H);
  const stats={h,net,ret:100*net/capital,dd,ddPct,rounds,orders:legs.length,fees,impact,fund,gross,positive:folds.filter(f=>f.net>0).length,held:pos};
  return {stats,folds,curve,legs};
}
const out={start:time(first),end:time(end),capital,qty,feeRate,slippage,candidates:grid.length,overlap,strategies:[]};
for(const h of [.25,4,6,8,24]){
  const get=inputs(h),train=[],plan=[],alt=[],few=[];
  if(h!==.25){
    const raw=history(h);
    for(let k=0;k<12;k++){
      const stop=first+30*k*D,events=raw.filter(([t])=>t>stop-360*D&&t<=stop);
      const all=grid.map(p=>({p,...fit(events,get(p))}));
      few.push(all.filter(s=>s.rounds>=1).sort((a,b)=>b.score-a.score||a.dd-b.dd)[0].p);
      const scores=all.filter(s=>s.rounds>=6);
      assert(scores.length);
      scores.sort((a,b)=>b.score-a.score||a.dd-b.dd);
      const {p,...info}=scores[0];
      plan.push(p);train.push({from:time(stop-360*D),to:time(stop),param:signame(p),...info});
      alt.push(scores.sort((a,b)=>b.net-a.net)[0].p);
    }
  }
  for(const params of h===.25?[Array(12).fill(fixed)]:[Array(12).fill(fixed),plan]){
    const full=replay(h,get,params),recent=replay(h,get,params,6);
    const row={...full,tuned:params===plan,train:params===plan?train:[],recent:recent.stats,
      stress:replay(h,get,params,0,slippage*2).stats.net,
      few:params===plan?replay(h,get,few).stats.net:null,
      alt:params===plan?replay(h,get,alt).stats.net:null};
    // Independent cash + inventory reconciliation from the actual list of legs.
    let cash=0,amount=0,i=0,peak=0,dd=0,pay=0;
    for(let t=first+900;t<=end;t+=900){
      const transfer=-amount*(funding.get(t)??0)/qty;
      cash+=transfer;pay+=transfer;
      while(i<row.legs.length&&row.legs[i].t===time(t)){
        const leg=row.legs[i++],delta=leg.lots*.0001;
        cash-=delta*leg.price+leg.fee;amount+=delta;
        assert(Math.abs(amount)<=qty);
      }
      const equity=cash+amount*tape.get(t);
      if(t%H===0)assert(Math.abs(equity-row.curve[(t-first)/H-1])<1e-6);
      peak=Math.max(equity,peak);dd=Math.max(dd,peak-equity);
    }
    assert(i===row.legs.length && Math.abs(dd-row.stats.dd)<1e-7 && Math.abs(pay-row.stats.fund)<1e-7);
    if(h===.25){
      assert.equal(recent.stats.rounds,reference.stats.rounds);
      assert(Math.abs(recent.stats.net-recent.stats.fund-reference.stats.net)<1e-7);
    }
    out.strategies.push(row);
    console.log(h,row.tuned,JSON.stringify({...row.stats,recent:row.recent.net,stress:row.stress,alt:row.alt},(_,v)=>typeof v==='number'?+v.toFixed(4):v));
  }
}
writeFileSync(file('walk.json'),JSON.stringify(out));
writeFileSync(file('inputs.json.gz'),gzipSync(JSON.stringify({
  funding:[...funding.keys()].map(t=>[t,rates.get(t),mark.get(t)]),
  bars:[...bars].map(([h,map])=>[h,[...map].sort((a,b)=>a[0]-b[0])])
})));
