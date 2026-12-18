import { ema, sma } from '../TickWire/dist/index.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { dualMaTarget } from '../demos/futures-optimizer.mjs';
import { closedBar } from './schedule.mjs';

export const specs = {
  btc15: ['BTC', '15m', 900000, 800, 80, 100, 0.001],
  zec1h: ['ZEC', '1h', 3600000, 300, 25, 30, 0.2],
};

// Keep the live allowlist separate from paper-only strategies.
export const btcStrategy = {average:ema, entryPeriod:specs.btc15[4], trendPeriod:specs.btc15[5], buffer:0.0035};
export const hourlyStrategies = {
  ZEC: {average:ema, entryPeriod:specs.zec1h[4], trendPeriod:specs.zec1h[5], buffer:0.0035, multiplier:0.01, lotStep:1},
  ETH: {average:ema, entryPeriod:80, trendPeriod:300, buffer:0.0035, multiplier:0.01, lotStep:0.1},
  SOL: {average:sma, entryPeriod:30, trendPeriod:300, buffer:0.0035, multiplier:1, lotStep:0.1},
  XRP: {average:sma, entryPeriod:30, trendPeriod:60, buffer:0.0025, multiplier:10, lotStep:0.1},
};
const hour=3600000;
const liveSpecs={...specs,btc8h:['BTC','8h',28800000,800,80,100,0.001]};
const strategies = { ...liveSpecs, btc6h:['BTC','1h',6*hour,...specs.btc15.slice(3)] };
for (const [base,{average,entryPeriod,trendPeriod}] of Object.entries(hourlyStrategies)) {
  const warm=Math.max(300,trendPeriod*(average===ema ? 8 : 1));
  strategies[base.toLowerCase()+'1h'] ??= [base,'1h',hour,warm,entryPeriod,trendPeriod];
}

// Only fresh, price-based signals opt in. No quote, account or order retries here.
const advisoryTurnover=id=>['btc8h','btc15','btc6h','zec1h','sol1h'].includes(id);
const turnoverTolerance=0.00001; // Other paper strategies retain confirmation.
const retryBudgetMs=57000;
const maxReads=40;
const offlineDelays=[400,800,1600];

export class CandleError extends Error {
  constructor(message,detail) {
    super(message);
    this.detail=detail;
  }
}

function validate(rows,from,step,count,allowEmpty=false,advisory=false) {
  if (rows.length!==count) throw new CandleError('Incomplete candle series',
    {reason:'count',step,expected:count,received:rows.length});
  for (const [i,r] of rows.entries()) {
    if (!r.closed || r.time!==from+i*step ||
        ![r.open,r.high,r.low,r.close].every(x=>Number.isFinite(x) && x>0) ||
        r.high<Math.max(r.open,r.close) || r.low>Math.min(r.open,r.close) ||
        (!advisory && (!Number.isFinite(r.volume) || r.volume<0 ||
        (!r.volume && (!allowEmpty || r.high!==r.low)))))
      throw new CandleError('Invalid candle at '+(from+i*step),
        {reason:!r.closed?'unclosed':r.time!==from+i*step?'timestamp':'invalid_ohlcv',step,index:i});
  }
}

function compareBars(bars,parts,n,strict,id,confirmTurnover,warn) {
  let drift=0;
  for (const [i,r] of bars.entries()) {
    const group=parts.slice(i*n,(i+1)*n);
    const volume=group.reduce((sum,x)=>sum+x.volume,0);
    const expected={open:group[0].open,close:group.at(-1).close,
      high:Math.max(...group.map(x=>x.high)),low:Math.min(...group.map(x=>x.low))};
    const fields=Object.keys(expected).filter(k=>r[k]!==expected[k]);
    const relative=Math.abs(r.volume-volume)/r.volume;
    if (warn) {
      const invalid=!Number.isFinite(relative) || !(r.volume>0) ||
        group.some(x=>!Number.isFinite(x.volume) || x.volume<0 || (!x.volume && x.high!==x.low));
      if (invalid || relative>1e-9) warn({time:r.time,reason:invalid?'invalid_turnover':'turnover_mismatch',
        nativeVolume:r.volume??null,minuteVolume:volume,relative:invalid?null:relative});
    } else if (!Number.isFinite(relative)) fields.push('volume');
    else if (relative>1e-9) {
      if (strict && confirmTurnover && relative<=turnoverTolerance) drift=Math.max(drift,relative);
      else if (strict) fields.push('volume');
      else console.warn(id+' warmup turnover discrepancy at '+r.time);
    }
    if (fields.length) throw new CandleError('Aggregate mismatch at '+r.time,
      {reason:'aggregate',time:r.time,fields,nativeClose:r.close,minuteClose:expected.close,
       nativeVolume:r.volume,minuteVolume:volume});
  }
  return drift;
}

async function readChunk(provider,id,base,timeframe,step,interval,sub,start,until,live,deadline) {
  const advisory=advisoryTurnover(id);
  const started=performance.now();
  let candidate,waitMs=0,requestMs=0,validationMs=0;
  const report=(event,attempt,detail)=>console.warn(JSON.stringify({
    event,id,bar:start,attempt,elapsedMs:Math.round(performance.now()-started),
    requestMs:Math.round(requestMs),validationMs:+validationMs.toFixed(3),waitMs:Math.round(waitMs),...detail
  }));
  for (let attempt=1;;attempt++) {
    live?.stop?.throwIfAborted();
    const remaining=Math.floor(deadline-performance.now());
    if (remaining<=0) throw new CandleError('Candle retry budget exceeded',{reason:'timeout'});
    const timeout=AbortSignal.timeout(live ? Math.min(3000,remaining) : 8000);
    const signal=live?.stop ? AbortSignal.any([timeout,live.stop]) : timeout;
    const read=async(tf,size)=>provider.getCandles(base+'/USDT',tf,{
      from:start,to:until-1,limit:(until-start)/size,signal,advisoryTurnover:advisory,
    });
    let checking;
    try {
      // Settle both reads before retrying. Never mix snapshots from different attempts.
      const sent=performance.now();
      const pair=await Promise.allSettled([read(timeframe,step),read(interval,sub)]);
      checking=performance.now();
      requestMs+=checking-sent;
      signal.throwIfAborted();
      if (checking>=deadline) throw new CandleError('Candle retry budget exceeded',{reason:'timeout'});
      const failed=pair.findIndex(x=>x.status==='rejected');
      if (failed>=0) {
        const error=pair[failed].reason;
        if (!live) throw error;
        const status=error?.context?.status ?? error?.status;
        throw new CandleError('Candle request failed',{reason:'request',tf:failed ? interval : timeframe,
          status:Number.isInteger(status)?status:undefined});
      }
      const [bars,parts]=pair.map(x=>x.value);
      validate(bars,start,step,(until-start)/step,false,advisory);
      validate(parts,start,sub,(until-start)/sub,true,advisory);
      const drift=compareBars(bars,parts,step/sub,interval==='1m',id,!!live,
        advisory ? detail=>report('candle_turnover_warning',attempt,detail) : undefined);
      if (drift) {
        // Both snapshots must independently match all minute OHLC values.
        // Never reuse a failed snapshot as confirmation, even after a network error.
        const prices=JSON.stringify(bars.map(r=>[r.open,r.high,r.low,r.close]));
        if (candidate!==prices) {
          candidate=prices;
          throw new CandleError('Confirm small turnover difference',{reason:'confirm_turnover',drift});
        }
      }
      validationMs+=performance.now()-checking;
      if (live) report(attempt>1?'candle_recovered':'candle_ready',attempt,{drift});
      // SQLite requires a finite value. Preserve valid turnover and flag unavailable values above.
      return advisory ? bars.map(r=>Number.isFinite(r.volume) && r.volume>=0 ? r : {...r,volume:0}) : bars;
    } catch (err) {
      if (checking!==undefined) validationMs+=performance.now()-checking;
      live?.stop?.throwIfAborted();
      const detail=err instanceof CandleError ? err.detail : {reason:timeout.aborted?'timeout':'unexpected'};
      if (detail.reason!=='confirm_turnover') candidate=undefined;
      let delay=live ? undefined : offlineDelays[attempt-1];
      if (live && attempt<maxReads) {
        const outage=detail.reason==='request'||detail.reason==='timeout';
        const early=performance.now()-started<10000;
        const intervalMs=outage ? (detail.status===429 ? 5000 : Math.min(5000,1000*attempt)) :
          !early ? 2000 : detail.reason==='confirm_turnover' ? 600 : 750;
        // Leave room for one final read rather than sleeping past the deadline.
        const room=Math.floor(deadline-performance.now()-500);
        if (room>=(outage ? intervalMs : 500)) delay=Math.min(intervalMs,room);
      }
      const retry=delay!==undefined;
      if (live) report(retry?'candle_retry':'candle_failed',attempt,{...detail,delayMs:retry?delay:undefined});
      else if (retry) console.warn(id+' candle retry '+attempt+' at '+start);
      if (!retry) {
        if (live && timeout.aborted) throw new CandleError('Candle request timed out',detail);
        throw err;
      }
      const sleeping=performance.now();
      await (live?.wait ?? sleep)(delay,undefined,{signal:live?.stop});
      waitMs+=performance.now()-sleeping;
    }
  }
}

// Gate timestamps identify opens. Include the entire final interval, never the next open.
// Longer subintervals are only for warmup outside the minute history limit.
export async function verifiedBars(provider,id,first,end,interval='1m',live) {
  const [base,timeframe,period]=strategies[id];
  const step=timeframe==='1h' ? hour : period;
  const sub=interval==='1m'?60000:interval==='5m'?300000:interval==='30m'?1800000:interval==='4h'?14400000:0;
  if (!sub || step>1200*sub || step%sub || sub>=step || first%step || end%step || end<first) throw Error('Invalid candle range');
  const result=[];
  const deadline=live ? performance.now()+retryBudgetMs : Infinity;
  for (let start=first; start<=end;) {
    const until=Math.min(end+step,start+Math.floor(1200*sub/step)*step);
    result.push(...await readChunk(provider,id,base,timeframe,step,interval,sub,start,until,live,deadline));
    start=until;
  }
  return result;
}

export function signalSide(id,rows,quantity) {
  const [base,,,warm,fast,slow]=strategies[id];
  const {average,buffer}=base==='BTC' ? btcStrategy : hourlyStrategies[base];
  // BTC 6h uses the final hourly close of each complete UTC block.
  const closes=(id==='btc6h' ? rows.filter((_,i)=>i%6===5) : rows).map(r=>r.close);
  return dualMaSide(closes,quantity,warm,{average,entryPeriod:fast,trendPeriod:slow,buffer});
}

export function dualMaSide(closes,quantity,warm,{average,entryPeriod,trendPeriod,buffer}) {
  const entry=average(closes,entryPeriod), trend=average(closes,trendPeriod);
  let side=Math.sign(quantity);
  for(let i=warm;i<closes.length;i++) {
    side=dualMaTarget(side,closes[i],closes[i-1],trend[i],entry[i]*(1+buffer),entry[i]*(1-buffer),
      entry[i-1]*(1+buffer),entry[i-1]*(1-buffer),true);
  }
  return side;
}

// No database mutations until the signal, quote and final clock check all succeed.
export async function prepareSignal(id,store,provider,clock=Date.now,{paper=false,live}={}) {
  if ((paper && id==='btc8h') || !Object.hasOwn(paper ? strategies : liveSpecs,id)) throw Error('Unsupported strategy');
  const [base,timeframe,step,warm]=strategies[id];
  const sourceStep=timeframe==='1h' ? hour : step;
  const last=store.db.prepare('SELECT * FROM '+id+'_decisions ORDER BY bar_time DESC LIMIT 1');
  const previous=last.get();
  const column='position_'+base.toLowerCase();
  const end=closedBar(clock(),step);
  if ((!paper && !previous) || (previous && (!Number.isFinite(previous[column]) ||
      !Number.isSafeInteger(previous.bar_time) || previous.bar_time%step || previous.bar_time>end)))
    throw Error('Missing or invalid strategy history');
  if (previous?.bar_time===end) return;
  const first=previous ? previous.bar_time+step : end;
  const held=previous?.[column] ?? 0;
  // Unverified chart data and historical shifted candles cannot seed the paper averages.
  const key={provider:paper ? provider.id+':paper-v1' : provider.id,symbol:base+'/USDT',timeframe};
  let from=first-warm*step;
  let history=store.readRange(key,from,first-1).candles;
  const bootstrap=paper && history.length!==warm*step/sourceStep;
  let begin=first;
  if (bootstrap) {
    // Recheck the old checkpoint without changing its decision, fills or cash.
    if (previous) { begin-=step; from-=step; }
    const interval=warm*step>800*hour ? '30m' : '5m';
    history=await verifiedBars(provider,id,from,begin-sourceStep,interval);
  }
  validate(history,from,sourceStep,warm*step/sourceStep,false,advisoryTurnover(id));
  const fresh=await verifiedBars(provider,id,begin,end+step-sourceStep,'1m',live);
  live?.stop?.throwIfAborted();
  const rows=history.concat(fresh);
  const overlap=(first-begin)/sourceStep;
  // A lagged checkpoint never processed its own closing price. Replay that
  // signal before the new bars, but only trade the final target once.
  const skip=overlap && previous.close===fresh[overlap-1].close ? overlap : 0;
  const computing=performance.now();
  const side=signalSide(id,rows.slice(skip),held);
  if (live) console.info(JSON.stringify({event:'signal_timing',id,bar:end,computeMs:+(performance.now()-computing).toFixed(3)}));
  const close=fresh.at(-1).close;
  function commit(save) {
    store.transaction(()=>{
      if (last.get()?.bar_time!==previous?.bar_time) return;
      const observed=clock();
      if (closedBar(observed,step)!==end || ![-1,0,1].includes(side)) throw Error('Decision expired');
      store.writeSeries(key,bootstrap ? rows : fresh,[[bootstrap ? from : first,end+step-1]]);
      save(observed);
    });
  }
  return {previous,held,side,close,end,missed:(end-first)/step,commit};
}

// Keep legacy balances frozen. Only the live allowlist may write these targets.
export async function tickLive(id,store,provider,clock=Date.now,live={}) {
  if (!Object.hasOwn(liveSpecs,id)) throw Error('Unsupported live strategy');
  const signal=await prepareSignal(id,store,provider,clock,{live});
  live.stop?.throwIfAborted();
  if (!signal) return;
  const {previous,side,end,close,missed,commit}=signal;
  const unit=liveSpecs[id][6];
  commit(observed=>{
    const values=[end,observed,close];
    if (id==='zec1h') values.push(side);
    const prior=previous[id.startsWith('btc')?'position_btc':'position_zec'];
    const quantity=side!==0 && Math.sign(prior)===side ? prior : side*unit;
    values.push(quantity,previous.cash_usdt,previous.equity_usdt,missed);
    if (id==='zec1h') values.push(null);
    const placeholders=values.map(()=>'?').join(',');
    store.db.prepare('INSERT INTO '+id+'_decisions VALUES('+placeholders+')').run(...values);
  });
}
