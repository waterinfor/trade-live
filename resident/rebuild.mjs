// Offline only. Read the original decisions, create a new, exclusive cache file.
import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync } from 'node:fs';
import { TradeDatabase } from '../demos/database.mjs';
import { GateioFuturesProvider } from '../TickWire/dist/index.js';
import { signalSide, specs, tickLive, verifiedBars } from './signal.mjs';
import { closedBar } from './schedule.mjs';
import assert from 'node:assert/strict';

const [source,destination]=process.argv.slice(2);
const original=new DatabaseSync(source,{readOnly:true});
closeSync(openSync(destination,'wx',0o600));
const stage=new TradeDatabase(destination);
const provider=new GateioFuturesProvider();
let aligned=true;
for (const [id,[base,timeframe,step,warm]] of Object.entries(specs)) {
  const col='position_'+base.toLowerCase();
  const table=id+'_decisions';
  const decisions=original.prepare('SELECT * FROM '+table+' ORDER BY bar_time').all();
  const first=decisions[0].bar_time;
  const end=decisions.at(-1).bar_time;
  const start=first-step*warm;
  assert.equal(end,closedBar(Date.now(),step));
  const key={provider:provider.id,symbol:base+'/USDT',timeframe};
  const args=[key.provider,key.symbol,timeframe];
  const old=original.prepare('SELECT * FROM candles WHERE provider=? AND symbol=? AND timeframe=? ORDER BY time').all(...args);
  assert.equal(old.length,warm+decisions.length);
  assert.ok(old.every((r,i)=>r.time===start+i*step));
  const bars=[...await verifiedBars(provider,id,start,first-step,'5m'),
    ...await verifiedBars(provider,id,first,end)];
  for (let i=0;i<warm;i++) {
    for (const field of ['open','high','low','close','volume'])
      assert.equal(old[i][field],bars[i][field],id+' warmup '+i+' '+field);
  }
  let side=0,changed=0,oldErrors=0;
  for (const [i,d] of decisions.entries()) {
    assert.equal(d.bar_time,first+i*step);
    assert.equal(d.close,old[i+warm].close);
    const prior=i?decisions[i-1][col]:0;
    const actual=Math.sign(d[col]);
    if (signalSide(id,old.slice(i,i+warm+1),prior)!==actual) oldErrors++;
    side=signalSide(id,bars.slice(i,i+warm+1),side);
    if (actual!==side) changed++;
  }
  // Exercise the live incremental path independently with the real previous position.
  const prev=Object.values(decisions.at(-2));
  stage.db.prepare('INSERT INTO '+table+' VALUES ('+prev.map(()=>'?').join(',')+')').run(...prev);
  await stage.append(key,bars.slice(0,-1),[[start,end-1]]);
  await tickLive(id,stage,provider);
  const last=stage.db.prepare('SELECT * FROM '+table+' ORDER BY bar_time DESC LIMIT 1').get();
  assert.equal(last.bar_time,end);
  assert.deepEqual(stage.readRange(key,start,end).candles,bars);
  const lots=id==='btc15'?10:20;
  const target=Math.sign(decisions.at(-1)[col])*lots;
  const incremental=Math.sign(last[col])*lots;
  console.log({id,end,warm,minuteVerified:decisions.length,oldErrors,changed,
    repaired:old.filter((r,i)=>['open','high','low','close','volume'].some(k=>r[k]!==bars[i][k])).length,
    oldClose:old.at(-1).close,newClose:last.close,target,replayed:side*lots,incremental});
  if (oldErrors || target!==side*lots || target!==incremental) aligned=false;
}
stage.db.close();
original.close();
if (!aligned) process.exitCode=1;
