import test from 'node:test';
import assert from 'node:assert/strict';
import { SQLiteStore } from '../TickWire/dist/series/sqlite.js';
import { executeTarget,openLedger } from '../zec-live/ledger.mjs';
import { symbol,SolDualGate,positionFromLegs,strategy } from './sol-dual.mjs';
import { liveConfig,schema,tickSol,step,validateTarget,warmBars } from './signal.mjs';
import { ema } from '../TickWire/dist/index.js';
import { guard } from '../resident/schedule.mjs';

const legs=(long,short)=>[
  {contract:'SOL_USDT',mode:'dual_long',size:String(long)},
  {contract:'SOL_USDT',mode:'dual_short',size:String(short)}
];
function fixture(t) {
  const venue=new SolDualGate({apiKey:'fixture',secret:'fixture'});
  t.after(()=>venue.close());
  const market={id:'SOL_USDT',symbol,contractSize:1,active:true,linear:true,
    contract:true,swap:true,spot:false,type:'swap',base:'SOL',quote:'USDT',settle:'USDT',
    precision:{amount:0.1,price:0.01},limits:{amount:{min:0.1,max:1000}},
    info:{in_delisting:false,enable_decimal:true}};
  venue.setMarkets([market]);
  return venue;
}

test('SOL only accepts the approved dual legs, step, multiplier and 0.5 target',t=>{
  const venue=fixture(t);
  assert.equal(positionFromLegs(legs(0,-0.5)).contracts,0.5);
  for(const rows of [[],legs(0.5,-0.1),legs(0.21,0),legs(-0.1,0),legs(0,0.5),legs(1,0)])
    assert.throws(()=>positionFromLegs(rows));
  venue.verifyOrderSize(symbol,0.5);
  for(const n of [0,0.1,0.2,0.3,0.4,0.6,1,2,5]) assert.throws(()=>venue.verifyOrderSize(symbol,n));
  venue.market(symbol).limits.amount.min=1;
  assert.throws(()=>venue.verifyOrderSize(symbol,0.5));
  assert.throws(()=>validateTarget({bar_time:step,quantity:2,close:55}));
});

test('real CCXT serialization sends decimal strings and fails closed without a fresh guard',async t=>{
  const venue=fixture(t);
  const sent=[];
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    assert.equal(url,'https://api.gateio.ws/api/v4/futures/usdt/orders');
    assert.equal(new Headers(opts.headers).get('X-Gate-Size-Decimal'),'1');
    const body=JSON.parse(opts.body);
    sent.push(body);
    return Response.json({...body,id:'123456789012345678',left:'0',status:'finished',finish_as:'filled',
      is_reduce_only:body.reduce_only,fill_price:'55.21',create_time:'1797472800'});
  });
  const send=(side,reduceOnly)=>venue.createOrder(symbol,'market',side,0.5,undefined,
    {reduceOnly,clientOrderId:'t-'+'1'.repeat(24)});
  await assert.rejects(send('buy',false));
  venue.checkFresh=()=>guard({bar_time:step,quantity:0.5},step,true,3*step);
  await assert.rejects(send('buy',false),/stale/);
  assert.equal(sent.length,0);
  let checks=0;
  venue.checkFresh=()=>{checks++};
  for(const side of ['buy','sell']) {
    const response=await send(side,side==='sell');
    assert.equal(response.amount,0.5);
    assert.equal(response.filled,0.5);
    assert.equal(response.side,side);
    assert.equal(response.reduceOnly,side==='sell');
  }
  assert.deepEqual(sent.map(r=>[r.size,r.reduce_only]),[['0.5',false],['-0.5',true]]);
  assert.equal(checks,4);
});

test('restart while reversing recovers the reduce-only order before any new leg',async t=>{
  const venue=fixture(t),db=openLedger(':memory:');
  t.after(()=>db.close());
  let position=0,crash=false;
  const orders=[];
  venue.checkFresh=()=>{};
  venue.privateFuturesGetSettleDualCompPositionsContract=async()=>legs(Math.max(0,position),Math.min(0,position));
  venue.privateFuturesGetSettleOrders=async()=>[];
  venue.privateFuturesGetSettlePriceOrders=async()=>[];
  venue.privateFuturesPostSettleOrders=async body=>{
    assert.equal(body.reduce_only,position!==0);
    if(body.reduce_only)assert.equal(Number(body.size),-position);
    position+=Number(body.size);
    const order={id:String(orders.length+1),clientOrderId:body.text,symbol,amount:0.5,
      side:body.size>0?'buy':'sell',reduceOnly:body.reduce_only,filled:0.5,status:'closed'};
    orders.push(order);
    if(crash)throw Error('unknown submit result');
    return order;
  };
  venue.parseOrder=o=>o;
  venue.fetchOrder=async id=>orders.find(o=>[o.id,o.clientOrderId].includes(id));
  venue.fetchOrderFills=async o=>[1,2,3,4,5].map(i=>({id:o.id+'-'+i,order:o.id,symbol,side:o.side,
    amount:0.1,price:55,fee:{currency:'USDT',cost:0.00275}}));
  const run=(bar,target)=>executeTarget(db,venue,{strategy,symbol,bar,target});
  assert.equal(await run(1,0.5),'aligned');
  crash=true;
  await assert.rejects(run(2,-0.5),/unknown submit result/);
  crash=false;
  assert.equal(await run(2,-0.5),'aligned');
  assert.equal(await run(2,-0.5),'aligned');
  assert.equal(await run(3,0),'aligned');
  assert.deepEqual(orders.map(o=>[o.side,o.reduceOnly]),[
    ['buy',false],['sell',true],['sell',false],['buy',true]]);
  venue.privateFuturesGetSettlePriceOrders=async()=>[{}];
  await assert.rejects(run(4,0.5),/outstanding/);
  assert.equal(orders.length,4);
});

test('hourly signals require a fresh crossing and never resize the target above 0.5',async t=>{
  const store=new SQLiteStore(':memory:');
  store.db.exec(schema);
  t.after(()=>store.db.close());
  const base=Date.UTC(2026,0,1);
  const provider={id:'fake',getCandles(_,tf,{from,limit,to}){
    const size={'1m':60000,'1h':step,'30m':1800000}[tf];
    assert.equal(to,from+size*limit-1);
    return Array.from({length:limit},(_,i)=>{
      const time=from+i*size,k=Math.floor((time-base)/step);
      const close=k<301?100:k<303?120:80;
      return {time,closed:true,open:close,high:close,low:close,close,volume:size/step};
    });
  }};
  const run=(i,init=false)=>tickSol(store,provider,{clock:()=>base+i*step,init});
  await assert.rejects(run(301),/checkpoint/);
  assert.equal((await run(301,true)).quantity,0);
  assert.equal(store.db.prepare('select count(*) n from candles').get().n,2001);
  assert.equal((await run(302)).quantity,0.5);
  assert.equal((await run(302)).quantity,0.5);
  const last=await run(304);
  assert.equal(last.quantity,-0.5);
  assert.equal(last.missed_bars,1);
  assert.equal(store.db.prepare('select count(*) n from sol_targets').get().n,3);
  store.db.prepare('DELETE FROM candles WHERE time=?').run(base);
  await assert.rejects(run(305),/warmup/);
});

test('SOL live EMA waits for a new 0.50% crossing after a flat SMA checkpoint', async t=>{
  assert.deepEqual(liveConfig,{average:ema,entryPeriod:35,trendPeriod:250,buffer:0.005});
  assert.equal(warmBars,2000);
  const store=new SQLiteStore(':memory:');
  t.after(()=>store.db.close());
  store.db.exec(schema);
  const base=Date.UTC(2026,0,1);
  const bar=(time,close,volume=60)=>({time,closed:true,open:close,high:close,low:close,close,volume});
  const warm=Array.from({length:2000},(_,i)=>bar(base+(i-1999)*step,100));
  await store.append({provider:'fake',symbol:'SOL/USDT',timeframe:'1h'},warm,[[warm[0].time,base+step-1]]);
  store.db.prepare('insert into sol_targets values(?,?,?,?,?)').run(base,base+step,100,0,0);
  const provider={id:'fake',getCandles(_,tf,{from,limit}){
    assert.ok(from>base);
    const price=from===base+step?100.45:100.60;
    return Array.from({length:limit},(_,i)=>bar(from+i*60000,price,tf==='1h'?60:1));
  }};
  const target=async k=>(await tickSol(store,provider,{clock:()=>base+k*step})).quantity;
  assert.equal(await target(1),0);
  assert.equal(await target(2),0);
  assert.equal(await target(3),0.5);
});

function retryFixture(t) {
  const store=new SQLiteStore(':memory:');
  t.after(()=>store.db.close());
  store.db.exec(schema);
  const base=Date.UTC(2026,0,1);
  const row=(time,close,volume)=>({time,open:close,high:close,low:close,close,volume,closed:true});
  const key={provider:'fake',symbol:'SOL/USDT',timeframe:'1h'};
  const warm=Array.from({length:warmBars},(_,i)=>row(base+(i-warmBars)*step,100,60));
  store.transaction(()=>store.writeSeries(key,warm,[[warm[0].time,base-1]]));
  store.db.prepare('insert into sol_targets values(?,?,?,?,?)').run(base-step,base,100,-0.5,0);
  const logs=[];
  t.mock.method(console,'warn',s=>logs.push(JSON.parse(s)));
  let hour=0,min=0,now=base+step+1200;
  const provider={id:key.provider,failUntil:Infinity,getCandles(pair,tf,{from,to,limit,signal}){
    assert.equal(pair,key.symbol);
    assert.equal(from,base);
    assert.equal(to,base+step-1);
    signal.throwIfAborted();
    if(tf==='1h') { hour++; return [row(from,120,60)]; }
    assert.equal(tf,'1m');
    assert.equal(limit,60);
    min++;
    const parts=Array.from({length:60},(_,i)=>row(from+i*60000,120,1));
    if(min===1) throw Error('provider-private-detail');
    if(min===2) parts.pop();
    else if(min<=this.failUntil) parts[59].high=121;
    else parts[59].volume=2;
    return parts;
  }};
  const snapshot=()=>[...store.db.prepare('select * from sol_targets').all(),
    store.db.prepare('select max(time) as t,count(*) as n from candles').get(),
    ...store.db.prepare('select * from coverage').all()];
  const run=(options={})=>tickSol(store,provider,{clock:()=>now,wait:async ms=>{now+=ms;},...options});
  return {store,provider,snapshot,run,logs,base,reads:()=>[hour,min],advance:ms=>{now+=ms;}};
}

test('SOL retries both feeds past the old limit and commits one verified reversal',async t=>{
  const f=retryFixture(t);
  f.provider.failUntil=7;
  const result=await f.run();
  assert.deepEqual(f.reads(),[8,8]);
  assert.equal(result.quantity,0.5);
  assert.equal(result.missed_bars,0);
  assert.equal(result.observed_at-f.base-step,1200+1000+6*750);
  assert.equal(f.logs.at(-1).event,'candle_recovered');
  assert.deepEqual(f.logs.slice(0,3).map(x=>x.reason),['request','count','aggregate']);
  assert.deepEqual(f.logs[2].fields,['high']);
  assert.equal(f.logs.at(-2).event,'candle_turnover_warning');
  assert.ok(!JSON.stringify(f.logs).includes('provider-private-detail'));
  assert.deepEqual(await f.run(),result);
  assert.deepEqual(f.reads(),[8,8]);
  assert.equal(f.store.db.prepare('select count(*) n from sol_targets').get().n,2);
});

test('SOL skips execution on exhaustion, then recovers in the same process next minute',async t=>{
  const f=retryFixture(t);
  const before=f.snapshot();
  assert.equal(await f.run(),null);
  assert.deepEqual(f.reads(),[40,40]);
  assert.equal(f.logs.at(-1).event,'candle_failed');
  assert.deepEqual(f.snapshot(),before);
  f.provider.failUntil=0;
  f.advance(16000);
  assert.equal((await f.run()).quantity,0.5);
  assert.deepEqual(f.reads(),[41,41]);
});

test('SOL cancellation skips the decision, expired decisions and corrupted history still fail',async t=>{
  const f=retryFixture(t);
  const before=f.snapshot();
  const stop=new AbortController();
  assert.equal(await f.run({stop:stop.signal,wait:async()=>stop.abort()}),null);
  assert.deepEqual(f.snapshot(),before);
  f.provider.failUntil=2;
  await assert.rejects(f.run({wait:async()=>f.advance(step)}),/Expired SOL decision/);
  assert.deepEqual(f.snapshot(),before);
  f.store.db.prepare('delete from candles where time=?').run(f.base-step);
  await assert.rejects(f.run(),/Invalid SOL warmup/);
});

