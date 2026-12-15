import test from 'node:test';
import assert from 'node:assert/strict';
import { nextRun, closedBar, guard } from '../resident/schedule.mjs';

test('align to wall clock, no accumulating drift or catch-up burst',()=>{
  const t=Date.UTC(2026,11,15,15);
  assert.equal(nextRun(t-1,1200),t+1200);
  assert.equal(nextRun(t+1200,1200),t+61200);
  assert.equal(nextRun(t+18000,20000),t+20000);
  assert.equal(nextRun(t+81000,20000),t+140000);
});
test('both live schedules reject disabled, missing, invalid and stale decisions',()=>{
  for (const step of [900000,3600000]) {
    const time=Date.UTC(2026,11,15,15);
    const row={bar_time:time-step,quantity:-5};
    assert.equal(closedBar(time,step),row.bar_time);
    guard(row,step,true,time);
    assert.throws(()=>guard(row,step,false,time));
    assert.throws(()=>guard(row,step,true,time+step));
    assert.throws(()=>guard(undefined,step,true,time));
    assert.throws(()=>guard({...row,quantity:NaN},step,true,time));
  }
});

import { TradeDatabase } from '../demos/database.mjs';
import { tickBtc } from '../demos/btc15-paper.mjs';
import { tickZec } from '../demos/zec1h-paper.mjs';
import { tickLive } from '../resident/signal.mjs';

for(const [id,base,step,warm,period] of [['btc15','BTC',900000,800,'15m'],['zec1h','ZEC',3600000,300,'1h']]){
  test(id+' live matches legacy on entry and reversal without recording simulated trades',async()=>{
    const live=new TradeDatabase(':memory:'), legacy=new TradeDatabase(':memory:');
    const start=Date.UTC(2026,0,1);
    const rows=Array.from({length:warm+4},(_,i)=>{
      const close=i<=warm?100:i<=warm+2?120:70;
      return {time:start+i*step,open:close,high:close,low:close,close,volume:1,closed:true};
    });
    let now=start+(warm+1)*step;
    const clock=()=>now;
    const provider={id:'fake',getQuote:()=>({bid:99,ask:100,time:now})};
    const client={publicGet:()=>({quanto_multiplier:'0.01',order_size_min:1,order_size_max:500})};
    const run=store=>id==='btc15'?tickBtc(id,store,provider,clock):tickZec(store,provider,client,clock);
    try {
      for(const store of [live,legacy]){
        await store.append({provider:'fake',symbol:base+'/USDT',timeframe:period},rows,[[start,start+rows.length*step-1]]);
        await run(store);
      }
      for(const diff of [1,2]){
        now+=step*diff;
        await run(legacy);
        await tickLive(id,live,{id:'fake'},clock);
        await tickLive(id,live,{id:'fake'},clock);
      }
      const query='SELECT bar_time,close,position_'+base.toLowerCase()+',missed_bars FROM '+id+'_decisions ORDER BY bar_time';
      assert.deepEqual(live.db.prepare(query).all(),legacy.db.prepare(query).all());
      const count='SELECT count(*) n FROM '+id+'_fills';
      assert.equal(live.db.prepare(count).get().n,0);
      assert.equal(legacy.db.prepare(count).get().n,3);
    }finally{live.db.close();legacy.db.close();}
  });
}
