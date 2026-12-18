// Standalone, offline, no trading clients. node btc-five.mjs [directory with dataset.json.gz]
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {resolve,join} from 'node:path';
import assert from 'node:assert/strict';
const dir=resolve(process.argv[2]??(existsSync('dataset.json.gz')?'.':'data/btc-five'));
const data=JSON.parse(gunzipSync(readFileSync(join(dir,'dataset.json.gz'))));
const {first,end,series,funds,corrections}=data;
const stake=10000,qty=.001,fee=.00075,slip=.0003,H=3600,D=24*H;
const time=t=>new Date((t+8*H)*1000).toISOString().slice(0,16).replace('T',' ');
const price=t=>series[900].values[(t-series[900].from)/900];
const cutoff=new Set(corrections.filter(a=>a[3]==='carry').map(a=>a[0]));
const funding=new Map(funds.map(([t,r,m])=>[t,r*m*qty]));
assert(funding.size===5478&&funds.every(([t,r,m],i)=>t===first+5*H+i*8*H&&Number.isFinite(r)&&m>0));
const bucket=(move,k=.15)=>move>=k?'牛市':move<=-k?'熊市':'震荡';
const boundaries=Array.from({length:21},(_,i)=>Date.UTC(2021,11+3*i,18,11)/1000);
assert.equal(boundaries.at(-1),end);
const periods=boundaries.slice(1).map((to,i)=>{
 const from=boundaries[i],move=price(to)/price(from)-1;
 return {from:time(from),to:time(to),move,kind:bucket(move),days:(to-from)/D};
});
const save=(name,v)=>writeFileSync(join(dir,name),v);
const csv=(name,rows)=>save(name+'.csv','\ufeff'+rows.map(a=>a.join(',')).join('\r\n')+'\r\n');
const legs=[['周期','时间 UTC+8','分段行情','操作','带方向张数','参考价','成交价','手续费','滑点成本','累计净额']];
const settlements=[['结算 UTC+8','历史费率','标记价','15分资金收入','4小时资金收入','8小时资金收入','日线资金收入'],...funds.map(([t,r,m])=>[time(t),r,m])];
function ema(a,i,n){
 const lo=Math.max(0,i-800),alpha=2/(n+1);
 let seed=0;
 for(let j=lo;j<lo+n;j++)seed+=a[j];
 let prev=seed/n,avg=prev;
 for(let j=lo+n;j<=i;j++){prev=avg;avg+=alpha*(a[j]-avg);}
 return [prev,avg];
}
function signals(step){
 const {from,values:a}=series[step],map=new Map();
 for(let t=Math.floor(first/step)*step+step;t<=end;t+=step){
  const i=(t-from)/step;
  assert(Number.isInteger(i)&&i>=100&&a[i]>0);
  const [p,v]=ema(a,i,80),trend=ema(a,i,100)[1],c=a[i];
  const up=c>trend&&c>v*1.0035&&a[i-1]<=p*1.0035;
  const down=c<trend&&c<v*.9965&&a[i-1]>=p*.9965;
  const target=up?1:down?-1:0;
  map.set(t,[c<=v*1.0035?-1:target,target,c>=v*.9965?1:target]);
 }
 return map;
}
class Metric{
 net=0;gross=0;fund=0;fees=0;slip=0;rounds=0;orders=0;dd=0;ddPct=0;peak=0;n=0;
 add(gross,fund,fees,slip,rounds,orders){
   this.n++;this.net+=gross+fund-fees-slip;
   this.gross+=gross;this.fund+=fund;this.fees+=fees;this.slip+=slip;
   this.rounds+=rounds;this.orders+=orders;
   this.peak=Math.max(this.peak,this.net);
   const draw=this.peak-this.net;
   this.dd=Math.max(this.dd,draw);this.ddPct=Math.max(this.ddPct,100*draw/(stake+this.peak));
 }
 finish(){
   assert(Math.abs(this.net-(this.gross+this.fund-this.fees-this.slip))<1e-6);
   this.ret=this.net/stake*100;this.days=this.n/96;
   return this;
 }
}
function run(name,step,targets,{skip=false,mult=1,begin=first,output=false}={}){
 const full=new Metric(),groups={},points=[],detailed=output;
 const metric=k=>groups[k]??=new Metric();
 let side=0,cash=0,last=price(begin),i=0,peak=0,maxDD=0,settled=0,delayed=0,lag;
 let highTime=begin,peakAt=begin,trough=begin;
 for(let t=begin+900;t<=end;t+=900){
  while(t>boundaries[i+1])i++;
  const c=price(t),rate=funding.get(t)??0;
  assert(c>0);
  const gross=qty*side*(c-last),pay=-side*rate;
  last=c;cash+=pay;
  if(detailed&&funding.has(t))settlements[++settled].push(pay);
  let next=targets.get(t)?.[side+1]??side;
  if(cutoff.has(t)&&next!==side){delayed++;if(skip)next=side;}
  let fees=0,loss=0,rounds=0,orders=0;
  if(next!==side){
   for(const [action,sign] of [['平仓',-side],['开仓',next]]){
    if(!sign)continue;
    const fill=c*(1+sign*slip*mult),cost=qty*fill*fee;
    cash-=qty*sign*fill+cost;fees+=cost;loss+=qty*c*slip*mult;orders++;
    if(action==='平仓')rounds++;
    if(detailed)legs.push([name,time(t),periods[i].kind,action,sign*10,c,fill,cost,qty*c*slip*mult,cash+(action==='平仓'?0:sign*qty*c)]);
   }
   side=next;
  }
  full.add(gross,pay,fees,loss,rounds,orders);
  const equity=cash+side*qty*c;
  assert(Math.abs(equity-full.net)<1e-6);
  if(equity>peak){peak=equity;highTime=t;}
  if(peak-equity>maxDD){maxDD=peak-equity;peakAt=highTime;trough=t;}
  if(detailed){
   if((t-first-900)%D===0)lag=bucket(price(t-900)/price(t-900-90*D)-1);
   for(const group of [periods[i].kind,'Q'+i,'Y'+Math.floor(i/4),'lag'+lag,'10'+bucket(periods[i].move,.10),'20'+bucket(periods[i].move,.20)]){
     metric(group).add(gross,pay,fees,loss,rounds,orders);
   }
   if((t-first)%D===0)points.push(+full.net.toFixed(6));
  }
 }
 assert(Math.abs(maxDD-full.dd)<1e-6);
 assert.equal(full.orders,full.rounds*2+Math.abs(side));
 if(output){
  assert.equal(settled,5478);
  for(const m of Object.values(groups))m.finish();
  for(const key of ['net','gross','fund','fees','slip','orders','rounds','n']){
    for(const prefix of ['','lag','10','20']){
     const total=['牛市','熊市','震荡'].reduce((n,k)=>n+(groups[prefix+k]?.[key]??0),0);
     assert(Math.abs(total-full[key])<1e-6);
    }
  }
 }
 return {full:full.finish(),groups,points,peakAt:time(peakAt),trough:time(trough),held:side*10,delayed};
}
const results=[];
const prev=existsSync(join(dir,'../btc-walk/walk.json'))?JSON.parse(readFileSync(join(dir,'../btc-walk/walk.json'))):null;
for(const [name,step] of [['15分钟',900],['4小时',14400],['8小时',28800],['日线',86400]]){
 const targets=signals(step);
 const r=run(name,step,targets,{output:true});r.name=name;
 r.stress=run(name,step,targets,{mult:2}).full;
 r.skip=run(name,step,targets,{skip:true}).full;
 r.recent=run(name,step,targets,{begin:end-360*D}).full;
 if(prev){
   const expected=prev.strategies.find(s=>!s.tuned&&s.stats.h===step/H).stats;
   for(const k of ['net','rounds','dd','orders','fund'])assert(Math.abs(expected[k]-r.recent[k])<1e-6,name+' '+k);
 }
 results.push(r);
 console.log(name,r.full.net,r.full.dd,r.full.rounds,r.full.orders,r.full.gross,r.full.fund,r.full.fees,r.full.slip,r.delayed,r.skip.net,r.stress.net);
}
save('results.json',JSON.stringify({periods,stake,qty,fee,slip,results,prices:Array.from({length:1827},(_,i)=>price(first+i*D))}));
csv('trades',legs);csv('funding',settlements);
csv('gaps',[['UTC+8','前一有效分钟收盘时间','采用价','来源'],...corrections.map(([t,p,c,k])=>[time(t),time(p),c,k])]);
const heads=['周期','分组','天数','净盈亏','收益率%','最大回撤金额','最大回撤%','平仓回合','成交笔数','毛盈亏','资金净额','手续费','滑点'];
const row=(name,k,m)=>[name,k,m.days,m.net,m.ret,m.dd,m.ddPct,m.rounds,m.orders,m.gross,m.fund,m.fees,m.slip];
csv('summary',[heads,...results.flatMap(r=>[['五年',r.full],...Object.entries(r.groups).filter(([k])=>!k.startsWith('Q'))].map(([k,m])=>row(r.name,k,m)))]);
csv('quarters',[['起始 UTC+8','结束 UTC+8','BTC涨跌幅%',...heads],...periods.flatMap((p,i)=>results.map(r=>[p.from,p.to,p.move*100,...row(r.name,p.kind,r.groups['Q'+i])]))]);

