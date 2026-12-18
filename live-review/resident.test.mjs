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
import { candleFeed } from '../demos/paper-fixture.mjs';

for(const [id,base,step,warm,period] of [['btc15','BTC',900000,800,'15m'],['zec1h','ZEC',3600000,300,'1h']]){
  test(id+' live matches paper on entry and reversal without recording simulated trades',async()=>{
    const live=new TradeDatabase(':memory:'), paper=new TradeDatabase(':memory:');
    const start=Date.UTC(2026,0,1);
    const rows=Array.from({length:warm+4},(_,i)=>{
      const close=i<=warm?100:i<=warm+2?120:70;
      return {time:start+i*step,open:close,high:close,low:close,close,volume:1,closed:true};
    });
    let now=start+(warm+1)*step;
    const clock=()=>now;
    const provider={id:'fake',getCandles:candleFeed(rows,period),getQuote:()=>({bid:99,ask:100,time:now})};
    const client={publicGet:()=>({quanto_multiplier:'0.01',order_size_min:1,order_size_max:500})};
    const run=store=>id==='btc15'?tickBtc(id,store,provider,clock):tickZec(store,provider,client,clock);
    try {
      for(const store of [live,paper]){
        await store.append({provider:'fake',symbol:base+'/USDT',timeframe:period},rows,[[start,start+rows.length*step-1]]);
        await run(store);
      }
      let attempts=0;
      provider.getCandles=async (symbol,tf,{from,to,limit})=>{
        assert.equal(symbol,base+'/USDT');
        assert.equal(to,now-1);
        assert.equal(from%step,0);
        const size=tf===period?step:60000;
        assert.equal(limit,(now-from)/size);
        const bars=Array.from({length:limit},(_,i)=>{
          const time=from+i*size;
          return {...rows[Math.floor((time-start)/step)],time,volume:size/step};
        });
        if(tf===period && ++attempts===1) bars[0].volume=0;
        return bars;
      };
      live.db.prepare('UPDATE candles SET volume=0,close=100 WHERE time>=?').run(now);
      for(const diff of [1,2]){
        now+=step*diff;
        await run(paper);
        await tickLive(id,live,provider,clock);
        await tickLive(id,live,provider,clock);
      }
      assert.equal(attempts,4);
      assert.equal(live.db.prepare("SELECT count(*) n FROM candles WHERE provider='fake' AND volume=0").get().n,0);
      const query='SELECT bar_time,close,position_'+base.toLowerCase()+',missed_bars FROM '+id+'_decisions ORDER BY bar_time';
      const byLots=(store,unit)=>store.db.prepare(query).all().map(r=>[
        r.bar_time,r.close,r['position_'+base.toLowerCase()]/unit,r.missed_bars]);
      assert.deepEqual(byLots(live,id==='btc15'?0.001:0.2),byLots(paper,id==='btc15'?0.0005:0.05));
      const size=id==='btc15'?0.001:0.2;
      assert.deepEqual(live.db.prepare(query).all().map(r=>[r.close,r['position_'+base.toLowerCase()],r.missed_bars]),
        [[100,0,0],[120,size,0],[70,-size,1]]);
      const count='SELECT count(*) n FROM '+id+'_fills';
      assert.equal(live.db.prepare(count).get().n,0);
      assert.equal(paper.db.prepare(count).get().n,3);
      const before=live.db.prepare('SELECT * FROM coverage').all();
      let tries=0;
      provider.getCandles=async (_,tf,{from,limit})=>{
        const size=tf===period?step:60000;
        const result=Array.from({length:limit},(_,i)=>({...rows[0],time:from+i*size,volume:size/step}));
        if(tf==='1m'){
          tries++;
          if(tries===1) result.pop();
          if(tries===2) result[0].time+=size;
          if(tries===3) result[0].high=110;
          if(tries>=4) {result[0].volume=10;result[0].low=90;}
        }
        return result;
      };
      now+=step;
      await assert.rejects(tickLive(id,live,provider,clock,{wait:async()=>{}}),/Aggregate mismatch/);
      assert.equal(tries,40);
      assert.deepEqual(live.db.prepare('SELECT * FROM coverage').all(),before);
      assert.equal(live.db.prepare('SELECT max(time) t FROM candles').get().t,now-2*step);
      assert.deepEqual(byLots(live,id==='btc15'?0.001:0.2),byLots(paper,id==='btc15'?0.0005:0.05));
    }finally{live.db.close();paper.db.close();}
  });
}
