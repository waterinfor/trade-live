import test from 'node:test';
import assert from 'node:assert/strict';
import { TradeDatabase } from '../demos/database.mjs';
import { tickLive, specs, verifiedBars } from '../resident/signal.mjs';
import {parseFuturesRow} from '../TickWire/dist/gateio/futures.js';

test('advisory turnover does not replace absent quote turnover with contracts or mask a bad price',()=>{
  const raw={t:0,o:'100',h:'101',l:'99',c:'101',v:1000};
  assert.equal(parseFuturesRow(raw,60000,60000).volume,1000);
  assert.ok(Number.isNaN(parseFuturesRow(raw,60000,60000,true).volume));
  assert.ok(Number.isNaN(parseFuturesRow({...raw,sum:'bad'},60000,60000,true).volume));
  assert.throws(()=>parseFuturesRow({...raw,c:'bad'},60000,60000,true));
});

function samples(t, sequence) {
  const logs=[],waits=[];
  let i=0;
  t.mock.method(console,'warn',s=>logs.push(JSON.parse(s)));
  const provider={getCandles(_,tf,{from,limit}){
    const s=sequence[Math.min(i,sequence.length-1)];
    const native=tf==='1h';
    if (!native) i++;
    if (!native && s.error) throw Object.assign(Error(),{status:429});
    return Array.from({length:limit},(_,j)=>({
      time:from+j*60000,closed:true,open:659.69,high:660.54,low:641.33,
      close:native && s.stale ? 647.70 : s.price ?? 647.45,
      volume:native ? s.volume ?? 22366314.8495 : 22366327.7985/60
    }));
  }};
  const start=1797559200000;
  return {logs,waits,run:(advance=()=>{})=>verifiedBars(provider,'zec1h',start,start,'1m',{
    wait:async ms=>{waits.push(ms);advance(ms);}
  })};
}

test('ZEC 11:00 rejects stale closes then accepts the first matching prices despite turnover drift', async t=>{
  const old={stale:true,volume:22360816.6261};
  const {run,logs,waits}=samples(t,[old,old,old,{},{}]);
  assert.equal((await run())[0].close,647.45);
  assert.deepEqual(waits,[750,750,750]);
  assert.equal(logs.at(-2).event,'candle_turnover_warning');
  assert.equal(logs.at(-1).event,'candle_recovered');
  assert.ok(logs.at(-2).relative>0 && logs.at(-2).relative<1e-5);
});

test('429 retains backoff, large turnover differences never require confirmation', async t=>{
  const {run,logs,waits}=samples(t,[{error:true},{volume:22366000}]);
  assert.equal((await run())[0].close,647.45);
  assert.deepEqual(waits,[5000]);
  assert.equal(logs.at(-2).reason,'turnover_mismatch');
});
for (const volume of [0,-1,Infinity,NaN]) test('unusable turnover '+volume+' warns without retry',async t=>{
  const {run,logs,waits}=samples(t,[{volume}]);
  assert.equal((await run())[0].volume,0);
  assert.deepEqual(waits,[]);
  assert.equal(logs[0].reason,'invalid_turnover');
});

test('an exact match needs only one read',async t=>{
  const {run,waits}=samples(t,[{volume:22366327.7985}]);
  await run();
  assert.deepEqual(waits,[]);
});

test('price disagreement never passes, including inside the turnover tolerance',async t=>{
  const {run,logs}=samples(t,[{stale:true}]);
  await assert.rejects(run(),/Aggregate mismatch/);
  assert.equal(logs.at(-1).event,'candle_failed');
  assert.deepEqual(logs.at(-1).fields,['close']);
});

test('an exact bar arriving after 45s is still read within the same cycle',async t=>{
  let elapsed=0;
  t.mock.method(performance,'now',()=>elapsed);
  const {run,logs,waits}=samples(t,[...Array(33).fill({stale:true}),{volume:22366327.7985}]);
  assert.equal((await run(ms=>{elapsed+=ms;}))[0].close,647.45);
  assert.ok(elapsed>45000 && elapsed<57000);
  assert.ok(waits.every(ms=>ms<=2000));
  assert.equal(logs.at(-1).waitMs,elapsed);
  assert.equal(logs.at(-1).event,'candle_recovered');
});

test('a prolonged mismatch stops at the budget, without an unbounded retry loop',async t=>{
  let elapsed=0;
  t.mock.method(performance,'now',()=>elapsed);
  const {run,logs}=samples(t,[{stale:true}]);
  await assert.rejects(run(ms=>{elapsed+=ms;}),/Aggregate mismatch/);
  assert.equal(elapsed,56500);
  assert.equal(logs.at(-1).event,'candle_failed');
  assert.ok(logs.filter(x=>x.event==='candle_retry').length<40);
});

for (const id of ['btc15','zec1h']) {
  test(id+' retries only candle reads, preserving checkpoint and order size',async t=>{
    const [base,tf,step,warm,,,unit]=specs[id];
    const store=new TradeDatabase(':memory:');
    t.after(()=>store.db.close());
    const end=Date.UTC(2026,11,17,2);
    const key={provider:'fixture',symbol:base+'/USDT',timeframe:tf};
    const row=(time,close,volume)=>({time,open:close,high:close,low:close,close,volume,closed:true});
    const history=Array.from({length:warm},(_,i)=>row(end+(i-warm)*step,100,step/60000));
    await store.append(key,history,[[history[0].time,end-1]]);
    const col='position_'+base.toLowerCase();
    const table=id+'_decisions';
    const initial=[end-step,end,100,...(id==='zec1h'?[-1]:[]),-unit,100,100,0,...(id==='zec1h'?[null]:[])];
    store.db.prepare('insert into '+table+' values('+initial.map(()=>'?').join(',')+')').run(...initial);
    const last=()=>store.db.prepare('select * from '+table+' order by bar_time desc limit 1').get();
    let now=end+step+1200;
    const logs=[];
    t.mock.method(console,'warn',s=>logs.push(JSON.parse(s)));
    let native=0,minute=0,failUntil=5;
    const provider={id:key.provider,async getCandles(symbol,period,{from,to,limit,signal}){
      assert.equal(symbol,key.symbol);
      assert.equal(to,from+step-1);
      signal.throwIfAborted();
      if (period===tf) { native++; return [row(from,120,step/60000)]; }
      minute++;
      if (minute===1) throw Error('private payload');
      const bars=Array.from({length:limit},(_,i)=>row(from+i*60000,120,1));
      if (minute===2) bars.pop();
      else if (minute===3) bars[0].time+=60000;
      else if (minute===4) bars[0].high=123;
      else if (minute===5) bars[0].volume=2;
      else if (minute<=failUntil) bars[0].low=119;
      return bars;
    }};
    const run=options=>tickLive(id,store,provider,()=>now,options);
    const wait=async ms=>{
      assert.equal(last().bar_time,end-step);
      now+=ms;
    };
    await run({wait});
    assert.deepEqual([native,minute],[5,5]);
    assert.equal(last().bar_time,end);
    assert.equal(last()[col],unit);
    assert.equal(last().missed_bars,0);
    assert.equal(last().observed_at-end-step,4450);
    assert.equal(logs.at(-1).event,'candle_recovered');
    assert.deepEqual(logs.slice(0,-1).map(r=>r.reason),['request','count','timestamp','aggregate','turnover_mismatch']);
    assert.equal(logs[4].event,'candle_turnover_warning');
    assert.ok(!JSON.stringify(logs).includes('private payload'));
    await run({wait});
    assert.equal(native,5);
    const previous=last();
    now+=step;
    failUntil=Infinity;
    await assert.rejects(run({wait:async()=>{}}),/Aggregate mismatch/);
    assert.equal(logs.at(-1).event,'candle_failed');
    assert.equal(logs.at(-1).attempt,40);
    assert.deepEqual(last(),previous);
    const controller=new AbortController();
    await assert.rejects(run({stop:controller.signal,wait:async()=>controller.abort()}),{name:'AbortError'});
    assert.deepEqual(last(),previous);
    await assert.rejects(run({wait:async()=>{now+=step;failUntil=0;}}),/expired/);
    assert.deepEqual(last(),previous);
    assert.equal(store.db.prepare('select max(time) as t from candles').get().t,end);
  });
}
