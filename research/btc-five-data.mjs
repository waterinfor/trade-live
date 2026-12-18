import {readFileSync,writeFileSync,readdirSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
import assert from 'node:assert/strict';
const dir=new URL('../data/btc-five/',import.meta.url);
const file=n=>new URL(n,dir),read=n=>readFileSync(file(n));
const files=readdirSync(dir),day=86400,first=1639825200,end=1797591600;
assert.equal(first,end-1826*day);
const fmt=t=>new Date(t*1000).toISOString().slice(0,16);
const cached=JSON.parse(gunzipSync(read('../btc-walk/inputs.json.gz')));
const prices=new Map(),native=new Map(),rates=new Map(),mark=new Map(),missing=[];
for(const [tf,step] of [['mark',28800],['1d',86400],['8h',28800],['4h',14400]]){
 const map=tf==='mark'?mark:new Map();
 for(const f of files.filter(f=>f.startsWith(tf+'-')&&f.endsWith('.json')).sort()){
  for(const row of JSON.parse(read(f))){
   const t=+row.t+step;
   assert(!map.has(t)&&t%step===0&&Number.isFinite(+row.c)&&+row.c>0);
   map.set(t,+row.c);
  }
 }
 console.log(tf,map.size,fmt(map.keys().next().value));
 if(tf!=='mark')native.set(step,map);
}
const csv=f=>gunzipSync(read(f)).toString().trim().split('\n');
for(const f of files.filter(f=>/^rates-\d+.gz$/.test(f))){
 for(const line of csv(f)){
  const [at,rate]=line.split(',').map(Number),t=Math.round(at/28800)*28800;
  assert(Math.abs(at-t)<180&&Number.isFinite(rate)&&!rates.has(t),line);
  rates.set(t,rate);
 }
}
for(const [t,r,p] of cached.funding){
 assert.equal(p,mark.get(t));
 if(rates.has(t))assert.equal(rates.get(t),r);
 rates.set(t,r);
}
for(const line of csv('../btc-walk/fund-202412.gz')){
 const [t,r]=line.split(',').map(Number);rates.set(t,r);
}
const funds=[];
for(let t=first+3600;t<=end;t+=3600)if(t%28800===0){
 if(!rates.has(t)||!mark.has(t))missing.push(t);
 funds.push([t,rates.get(t),mark.get(t)]);
}
console.log('missing rates or marks',missing.length,missing.slice(0,10).map(fmt));
const corrections=[];
for(const name of [...files.filter(f=>f.startsWith('min-')&&f.endsWith('.gz')).sort(),...readdirSync(file('../replay180/')).filter(n=>/^202[56]\d\d\.gz$/.test(n)).sort().map(f=>'../replay180/'+f)]){
 let prev=0,last;
 for(const line of csv(name)){
  const [a,,p]=line.split(','),t=+a+60;
  assert(t>prev&&+p>0,name+' '+line);
  if(prev&&t>prev+60){
   for(let u=Math.floor(prev/900)*900+900;u<t;u+=900)if(u>=first-90*day&&u<=end-180*day){
    const exact=native.get(14400).get(u)??native.get(28800).get(u);
    corrections.push([u,prev,exact??last,exact?'native':'carry',+p]);
    prices.set(u,exact??last);
   }
  }
  if(t%900===0)prices.set(t,+p);
  prev=t;last=+p;
 }
}
const old=new Map(cached.bars).get(.25);
let changed=0;
for(const [t,c] of old)if(t>=end-180*day){
 if(prices.has(t)&&prices.get(t)!==c)changed++;
 prices.set(t,c);
}
console.log('gaps',corrections.length,corrections.map(([t,p,c,k])=>[fmt(t),t-p,k]).slice(0,20),'recent overlap changes',changed);
const series={};
for(const step of [900,14400,28800,86400]){
 const source=step===900?prices:native.get(step);
 const from=step===900?first-90*day:Math.max(Math.floor(first/step)*step-step*800,step===86400?source.keys().next().value:0);
 const values=[];let count=0;
 for(let t=from;t<=end;t+=step){
  let c=source.get(t);
  if(!c&&step===14400){c=prices.get(t);count++;}
  assert(c>0,'missing '+step+' '+fmt(t));
  values.push(c);
 }
 console.log(step,fmt(from),values.length,'from minute',count);
 series[step]={from,values};
}
assert.equal(missing.length,0);
assert.equal(funds.length,5478);
writeFileSync(file('dataset.json.gz'),gzipSync(JSON.stringify({first,end,series,funds,corrections})));

