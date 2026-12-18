import test from 'node:test';
import assert from 'node:assert/strict';
import {SQLiteStore} from '../TickWire/dist/series/sqlite.js';
import {arm,activate,exitTarget,plan,step8 as step} from './btc-handoff.mjs';
import {prepareSignal,tickLive,verifiedBars} from './signal.mjs';

function fixture(){
 const store=new SQLiteStore(':memory:'),db=store.db;
 const end=step*10000;
 db.exec('CREATE TABLE btc15_decisions(bar_time INTEGER PRIMARY KEY, position_btc REAL,cash_usdt REAL,equity_usdt REAL)');
 const insert=db.prepare('INSERT INTO btc15_decisions VALUES(?,?,10000,10000)');
 insert.run(end,-.001);
 const calls=[];
 const provider={id:'test',async getCandles(symbol,tf,q){
   const size={'8h':step,'4h':step/2,'1m':60000}[tf];
   assert.equal(q.limit,(q.to+1-q.from)/size);
   assert(Number.isInteger(q.limit)&&q.limit<=1200);
   calls.push([tf,q.limit]);
   return Array.from({length:q.limit},(_,i)=>{
     const time=q.from+i*size,c=time>=end+step?110:100;
     return {time,open:c,close:c,high:c,low:c,closed:true,volume:size};
   });
 }};
 return {store,db,end,insert,provider,calls};
}
test('one-way BTC handoff never opens the old reverse leg, including restart and pending fills',async t=>{
 const {store,db,end,insert,provider,calls}=fixture();t.after(()=>db.close());
 assert.equal(plan(db),null);assert.throws(()=>arm(db,end,.001));
 arm(db,end,-.001);
 assert.equal(plan(db),'waiting');assert.equal(exitTarget(plan(db),-10,-10),-10);
 assert.throws(()=>exitTarget(plan(db),0,-10));
 insert.run(end+900000,.001);
 assert.equal(exitTarget(plan(db),-10,10),0);
 insert.run(end+1800000,-.001);
 assert.equal(exitTarget(plan(db),0,-10),0);
 const abort=new AbortController(),now=()=>end+step+1234;
 await assert.rejects(activate(store,provider,abort.signal,async()=>false,now),/flat/);
 assert.equal(plan(db),'closing');
 await activate(store,provider,abort.signal,async()=>true,now);
 assert.equal(plan(db),'btc8h');
 const rows=()=>db.prepare('SELECT * FROM btc8h_decisions ORDER BY bar_time').all();
 assert.equal(rows()[0].position_btc,0);
 await tickLive('btc8h',store,provider,now);
 assert.equal(rows().length,1);
 await tickLive('btc8h',store,provider,()=>now()+step);
 assert.equal(rows()[1].position_btc,.001);
 assert.equal(rows()[1].bar_time,end+step);
 assert.deepEqual(calls.slice(-2),[['8h',1],['1m',480]]);
 assert.equal(db.prepare('SELECT count(*) n FROM btc15_decisions').get().n,3);
 await assert.rejects(activate(store,provider,abort.signal,async()=>true,now));
});
test('8h paper carries existing contracts and decides only on the next close',async t=>{
 const {db,store,provider,end,calls}=fixture();t.after(()=>db.close());
 db.exec('CREATE TABLE btc8h_decisions(bar_time INTEGER PRIMARY KEY,position_btc REAL,close REAL)');
 const tick=now=>prepareSignal('btc8h',store,provider,()=>now,{paper:true});
 const seed=await tick(end+step);
 seed.commit(()=>db.prepare('INSERT INTO btc8h_decisions VALUES(?,?,?)').run(seed.end,-.001,seed.close));
 assert.equal(await tick(end+step*2-1),undefined);
 calls.length=0;
 const next=await tick(end+step*2);
 assert.equal(next.held,-.001);
 assert.equal(next.side,1);
 assert.equal(next.missed,0);
 assert.deepEqual(calls,[['8h',1],['1m',480]]);
});
test('8h catch-up chunks stay aligned to complete bars',async t=>{
 const {db,provider,end,calls}=fixture();t.after(()=>db.close());
 assert.equal((await verifiedBars(provider,'btc8h',end,end+step*2)).length,3);
 assert.deepEqual(calls,[['8h',2],['1m',960],['8h',1],['1m',480]]);
});
test('ordinary exit also stays flat until a new 8h decision',t=>{
 const {db,end,insert}=fixture();t.after(()=>db.close());
 arm(db,end,-.001);insert.run(end+900000,0);
 assert.equal(plan(db),'closing');assert.equal(exitTarget(plan(db),-10,0),0);
});
