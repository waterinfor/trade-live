import { ema, loadCandles } from '../TickWire/dist/index.js';
import { dualMaTarget } from '../demos/futures-optimizer.mjs';
import { closedBar } from './schedule.mjs';

const specs = {
  btc15: ['BTC', '15m', 900000, 800, 80, 100, 0.0005],
  zec1h: ['ZEC', '1h', 3600000, 300, 25, 30, 0.05],
};

// Continue the existing signal series. Leave legacy cash/equity columns frozen;
// exchange accounting is exclusively in the execution and review ledgers.
export async function tickLive(id,store,provider,clock=Date.now) {
  if (!Object.hasOwn(specs,id)) throw Error('Unsupported live strategy');
  const [base,timeframe,step,warm,fast,slow,unit]=specs[id];
  const last=store.db.prepare('SELECT * FROM '+id+'_decisions ORDER BY bar_time DESC LIMIT 1');
  const previous=last.get();
  const column='position_'+base.toLowerCase();
  if (!previous || !Number.isFinite(previous[column]) || previous.bar_time%step!==0)
    throw Error('Missing or invalid strategy history');
  const end=closedBar(clock(),step);
  if (previous.bar_time>=end) return;
  const first=previous.bar_time+step;
  const from=first-warm*step;
  const rows=await loadCandles({provider,instrument:base+'/USDT',timeframe,from,to:end,store});
  if (rows.length!==1+(end-from)/step || rows.some((r,i)=>!r.closed || r.time!==from+i*step ||
      !Number.isFinite(r.close) || r.close<=0)) throw Error('Incomplete candle series');
  const closes=rows.map(r=>r.close);
  const entry=ema(closes,fast), trend=ema(closes,slow), buffer=0.0035;
  let side=Math.sign(previous[column]);
  for(let i=warm;i<rows.length;i++) {
    side=dualMaTarget(side,closes[i],closes[i-1],trend[i],entry[i]*(1+buffer),entry[i]*(1-buffer),
      entry[i-1]*(1+buffer),entry[i-1]*(1-buffer),true);
  }
  const observed=clock();
  if (closedBar(observed,step)!==end || ![-1,0,1].includes(side)) throw Error('Decision expired');
  store.transaction(()=>{
    if (last.get().bar_time!==previous.bar_time) return;
    const values=[end,observed,closes.at(-1)];
    if (id==='zec1h') values.push(side);
    values.push(side*unit,previous.cash_usdt,previous.equity_usdt,(end-first)/step);
    if (id==='zec1h') values.push(null);
    const placeholders=values.map(()=>'?').join(',');
    store.db.prepare('INSERT INTO '+id+'_decisions VALUES('+placeholders+')').run(...values);
  });
}
