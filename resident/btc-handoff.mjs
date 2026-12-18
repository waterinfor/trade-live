import {closedBar} from './schedule.mjs';
export const step8=28800000;

// Only arm while the service is stopped under its existing exclusive worker lock.
export function arm(db,bar,quantity){
  const current=db.prepare('SELECT bar_time,position_btc FROM btc15_decisions ORDER BY bar_time DESC LIMIT 1').get();
  if(!current || current.bar_time!==bar || current.position_btc!==quantity || Math.abs(quantity)!==.001)
    throw Error('Changed BTC position or decision');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE btc8h_plan(id INTEGER PRIMARY KEY CHECK(id=1),armed_bar INTEGER NOT NULL,
      quantity REAL NOT NULL,activated_at INTEGER,seed INTEGER);
      CREATE TABLE btc8h_decisions(bar_time INTEGER PRIMARY KEY,observed_at INTEGER NOT NULL,
      close REAL NOT NULL,position_btc REAL NOT NULL,cash_usdt REAL NOT NULL,
      equity_usdt REAL NOT NULL,missed_bars INTEGER NOT NULL)`);
    db.prepare('INSERT INTO btc8h_plan VALUES(1,?,?,NULL,NULL)').run(bar,quantity);
    db.exec('COMMIT');
  } catch(e) {db.exec('ROLLBACK');throw e;}
}
export function plan(db){
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='btc8h_plan'").get())return null;
  const p=db.prepare('SELECT * FROM btc8h_plan WHERE id=1').get();
  if(!p||Math.abs(p.quantity)!==.001)throw Error('Invalid BTC handoff');
  if(p.activated_at!=null)return 'btc8h';
  // The first exit is sticky even across delayed acknowledgements and restarts.
  return db.prepare('SELECT 1 FROM btc15_decisions WHERE bar_time>? AND position_btc<>? LIMIT 1')
    .get(p.armed_bar,p.quantity)?'closing':'waiting';
}
export function exitTarget(state,held,target){
  if(state==='closing')return 0;
  if(state==='waiting' && (!held||target!==held))throw Error('BTC handoff cannot add exposure');
  return target;
}
export async function history8(provider,stop,now=Date.now){
  const {verifiedBars}=await import('./signal.mjs');
  const end=closedBar(now(),step8);
  const live={stop:AbortSignal.any([stop,AbortSignal.timeout(20000)])};
  const rows=await verifiedBars(provider,'btc8h',end-799*step8,end,'4h',live);
  const [latest]=await verifiedBars(provider,'btc8h',end,end,'1m',live);
  if(rows.length!==800 || ['time','open','high','low','close'].some(k=>rows.at(-1)[k]!==latest[k]))
    throw Error('BTC 8h warmup mismatch');
  return rows;
}
export async function activate(store,provider,stop,verifyFlat,now=Date.now){
  const db=store.db;
  if(plan(db)!=='closing')throw Error('BTC exit not requested');
  const rows=await history8(provider,stop,now);
  if(await verifyFlat()!==true)throw Error('BTC flat confirmation failed');
  stop.throwIfAborted();
  store.transaction(()=>{
    const observed=now(),bar=rows.at(-1);
    if(plan(db)!=='closing'||bar.time!==closedBar(observed,step8))throw Error('Expired handoff');
    const old=db.prepare('SELECT * FROM btc15_decisions ORDER BY bar_time DESC LIMIT 1').get();
    store.writeSeries({provider:provider.id,symbol:'BTC/USDT',timeframe:'8h'},rows,[[rows[0].time,bar.time+step8-1]]);
    // A zero-position anchor, not a retroactive entry on a pre-cutover candle.
    db.prepare('INSERT INTO btc8h_decisions VALUES(?,?,?,0,?,?,0)').run(
      bar.time,observed,bar.close,old.cash_usdt,old.equity_usdt);
    db.prepare('UPDATE btc8h_plan SET activated_at=?,seed=? WHERE id=1').run(observed,bar.time);
  });
}
