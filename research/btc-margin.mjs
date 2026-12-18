import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const dir=new URL('../data/btc-five/',import.meta.url);
const read=f=>readFileSync(new URL(f,dir),'utf8'),json=f=>JSON.parse(read(f));
const csv=f=>read(f).trim().split(/\r?\n/).slice(1).map(x=>x.split(','));
const time=s=>Date.parse(s.replace(' ','T')+':00+08:00')/1000;
const fmt=t=>new Date((t+28800)*1000).toISOString().slice(0,16).replace('T',' ');
const bars=new Map(),end=1797591600;
for(const f of readdirSync(dir).filter(n=>/^mark-\d+\.json$/.test(n)))for(const row of json(f))bars.set(+row.t,row);
const last=json('last-mark.json');
assert(last.length===12&&Math.max(...last.map(r=>r.t))+900===end);
bars.set(end-10800,{l:Math.min(...last.map(v=>+v.l)),h:Math.max(...last.map(v=>+v.h)),c:last.at(-1).c});
const fills=csv('trades.csv'),funds=csv('funding.csv');
const rate=.00075,mm=.003+rate;
const details=[];
for(const [index,r] of json('results.json').results.entries()){
 const fund=new Map(funds.map(x=>[time(x[0]),+x[index+3]]));
 const rows=fills.filter(x=>x[0]===r.name);
 const summary={};
 for(const L of [1,2,3,4,5,10]){
  let pos=null,net=0,need=0,cross=0,top=0,peak=0,worst=null,block=null,alerts=0,near=0,events=0;
  for(let i=0;i<rows.length;i++){
   const row=rows[i],side=Math.sign(+row[4]),entry=+row[6],fee=+row[7],a=time(row[1]),next=rows[i+1],b=next?time(next[1]):end;
   assert.equal(row[3],'开仓');
   const im=.001*entry*(1/L+rate*(side<0?1+1/L:1));
   const required=im+fee-net;
   if(required>need){need=required;block=[row[1],entry,net,im,fee];}
   cross=Math.max(cross,required);
   peak=Math.max(peak,im);
   net-=fee;
   let funding=0,min=Infinity,at,extreme;
   function check(t,p){
    const balance=side*.001*(p-entry)+funding-.001*p*mm;
    cross=Math.max(cross,-balance-net);
    if(balance+im<min){min=balance+im;at=fmt(t);extreme=p}
   }
   for(let t=Math.floor(a/28800)*28800;t<b;t+=28800){
    const v=bars.get(t);
    assert(v);
    check(t,side>0?+v.l:+v.h);
    if(t+28800<=b){
     funding+=fund.get(t+28800)??0;
     check(t+28800,+v.c);
    }
   }
   if(min<0)alerts++;
   if(min<im*.10)near++;
   if(!worst||worst.min>min)worst={min,at,extreme,from:row[1],to:fmt(b),side,entry,im};
   top=Math.max(top,required+Math.max(0,-min));
   if(L===5)details.push([r.name,row[1],fmt(b),side,entry,im,fee,net+fee,required,min,at,extreme,funding]);
   if(next){
    assert.equal(next[3],'平仓');
    net+=funding+side*.001*(+next[6]-entry)-Number(next[7]);
    assert(Math.abs(net-Number(next[9]))<1e-6);i++;
   }else net+=funding+side*.001*(44594.6-entry);
   events++;
  }
  assert(Math.abs(net-r.full.net)<1e-6);
  summary[L]={need,cross,peak,top,alerts,near,events,worst,block};
 }
 console.log(r.name,summary[5], 'others',Object.entries(summary).map(([l,s])=>[l,+s.need.toFixed(2),s.alerts,+s.cross.toFixed(2)]));
}
writeFileSync(new URL('margin.csv',dir),'\ufeff'+[['周期','开仓 UTC+8','结束 UTC+8','方向','开仓价','初始保证金','开仓费','开仓前累计净额','初始资金需求','压力测试最低余量','最不利8小时起点或结算时间','标记价','资金费净收入'],...details].map(r=>r.join(',')).join('\r\n'));

