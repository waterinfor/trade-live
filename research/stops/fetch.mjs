// Public Gate USDT perpetual data only. All timestamps are Unix seconds.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {writeFileSync,readFileSync,mkdirSync,existsSync} from 'node:fs';
import {gzipSync,gunzipSync} from 'node:zlib';
import assert from 'node:assert/strict';
const dir=new URL('../../data/stops-1218/',import.meta.url);
mkdirSync(dir,{recursive:true});
const end=1797591600, day=86400, curl=promisify(execFile);
const tasks=[];
async function fetchPage(file,endpoint,params){
  const path=new URL(file+'.json.gz',dir);
  if(existsSync(path))return JSON.parse(gunzipSync(readFileSync(path)));
  const {stdout}=await curl('curl.exe',['--retry','2','--retry-all-errors','--max-time','20','-fsS',
    'https://api.gateio.ws/api/v4/futures/usdt/'+endpoint+'?'+new URLSearchParams(params)],{maxBuffer:4000000});
  const rows=JSON.parse(stdout);
  assert(Array.isArray(rows) && rows.length>0,file+' empty');
  writeFileSync(path,gzipSync(stdout));
  return rows;
}
for(const coin of ['BTC','ZEC','SOL']){
  for(const step of coin==='BTC'?[900]:[900,3600]){
    const interval=step===900?'15m':'1h';
    for(const prefix of ['','mark_']){
      const name=prefix+coin+'-'+interval;
      const start=end-(step===900?99:400)*day;
      for(let from=start;from<end;from+=1800*step){
        const to=Math.min(from+1800*step,end);
        tasks.push(async()=>{
          const rows=await fetchPage(name+from,'candlesticks',{contract:prefix+coin+'_USDT',interval,from,to:to-1});
          rows.sort((a,b)=>a.t-b.t);
          assert.equal(rows.length,(to-from)/step,name+' '+from+' '+rows.length);
          assert(rows.every((r,i)=>r.t===from+i*step && +r.l>0 && +r.l<=Math.min(+r.o,+r.c) && +r.h>=Math.max(+r.o,+r.c)));
        });
      }
    }
  }
  for(let to=end;to>end-(coin==='BTC'?90:150)*day;to-=30*day){
    tasks.push(async()=>{
      await fetchPage(coin+'-rates-'+to,'funding_rate',{contract:coin+'_USDT',from:to-30*day-3600,to,limit:1000});
    });
  }
}
let done=0;
async function worker(){
  while(tasks.length){
    try{await tasks.shift()();if(++done%10===0)console.log('verified',done);}
    catch(e){console.error(e.message.slice(0,260));process.exitCode=1;}
  }
}
await Promise.all([worker(),worker(),worker()]);
console.log('total',done);
