import { ema } from '../TickWire/dist/index.js';
import { CandleError, dualMaSide, verifiedBars } from '../resident/signal.mjs';
import { closedBar } from '../resident/schedule.mjs';
import { orderContracts } from './sol-dual.mjs';

export const step = 3600000;
export const liveConfig = Object.freeze({average:ema,entryPeriod:35,trendPeriod:250,buffer:0.005});
export const warmBars = 8 * liveConfig.trendPeriod;
export const latest = db => db.prepare('SELECT * FROM sol_targets ORDER BY bar_time DESC LIMIT 1').get();

export function validateTarget(row) {
  if (!row || !Number.isSafeInteger(row.bar_time) || row.bar_time % step ||
      ![-orderContracts,0,orderContracts].includes(row.quantity) ||
      !Number.isFinite(row.close) || row.close <= 0)
    throw Error('Invalid SOL checkpoint');
  return row;
}

export async function tickSol(store,provider,{init=false,clock=Date.now,stop,wait}={}) {
  const previous = latest(store.db);
  if (previous || !init) validateTarget(previous);
  const end = closedBar(clock(),step);
  if (previous?.bar_time === end) return previous;
  if (previous?.bar_time > end) throw Error('Future SOL checkpoint');
  const first = previous ? previous.bar_time + step : end;
  const from = first - warmBars*step;
  const key = {provider:provider.id,symbol:'SOL/USDT',timeframe:'1h'};
  const warm = previous ? store.readRange(key,from,first-1).candles :
    await verifiedBars(provider,'sol1h',from,first-step,'30m');
  if (warm.length !== warmBars || warm.some((r,i)=>r.time !== from+i*step || !r.closed ||
      !Number.isFinite(r.close) || !(r.low > 0 && r.low <= r.close && r.close <= r.high)) ||
      (previous && warm.at(-1).close !== previous.close))
    throw Error('Invalid SOL warmup');
  // A failed fresh read must never return the old target to the executor.
  let fresh;
  try {
    fresh = await verifiedBars(provider,'sol1h',first,end,'1m',init ? undefined : {stop,wait});
  } catch (error) {
    if (!init && (stop?.aborted || error instanceof CandleError)) return null;
    throw error;
  }
  if (stop?.aborted) return null;
  const computing=performance.now();
  const side = dualMaSide(warm.concat(fresh).map(r=>r.close),previous?.quantity ?? 0,warmBars,liveConfig);
  if (!init) console.info(JSON.stringify({event:'signal_timing',id:'sol1h',bar:end,computeMs:+(performance.now()-computing).toFixed(3)}));
  const target = validateTarget({bar_time:end,quantity:side*orderContracts,close:fresh.at(-1).close});
  store.transaction(()=>{
    const at = clock();
    if (closedBar(at,step) !== end || latest(store.db)?.bar_time !== previous?.bar_time)
      throw Error('Expired SOL decision');
    store.writeSeries(key,previous ? fresh : warm.concat(fresh),[[previous ? first : from,end+step-1]]);
    store.db.prepare('INSERT INTO sol_targets(bar_time,observed_at,close,quantity,missed_bars) VALUES(?,?,?,?,?)')
      .run(end,at,target.close,target.quantity,(end-first)/step);
  });
  return latest(store.db);
}

export const schema = `CREATE TABLE IF NOT EXISTS sol_targets(
  bar_time INTEGER PRIMARY KEY, observed_at INTEGER NOT NULL, close REAL NOT NULL,
  quantity REAL NOT NULL CHECK(quantity IN (-${orderContracts},0,${orderContracts})), missed_bars INTEGER NOT NULL)`;
