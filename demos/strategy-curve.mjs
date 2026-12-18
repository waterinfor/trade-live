import { ema, loadCandles } from '../TickWire/dist/index.js';
import { btcStrategy, hourlyStrategies } from '../resident/signal.mjs';

export async function strategyCurve(provider,store,base,from,to,strategy,load = loadCandles) {
  const btc = base === 'BTC';
  const step = btc ? (strategy === 'btc8h' ? 28800000 : strategy === 'btc6h' ? 21600000 : 900000) : 3600000;
  const source = step===28800000 ? step : Math.min(step,3600000);
  const config = btc ? btcStrategy
    : Object.hasOwn(hourlyStrategies,base) ? hourlyStrategies[base] : null;
  const warmup = config ? Math.max(300,config.trendPeriod * (config.average === ema ? 8 : 1)) : 0;
  const first = Math.floor(from/step)*step;
  const last = Math.floor(to/step)*step;
  const options = {provider,store,instrument:base + '/USDT',timeframe:source === 28800000 ? '8h' : source === 900000 ? '15m' : '1h',
    from:first-step, to:last-1};
  let candles;
  try {
    candles = await load({...options,from:options.from-warmup*step});
  } catch {
    candles = await load(options);
  }
  const rows = candles.filter(c => c.closed && (c.time+source)%step === 0);
  const points = [];
  let closes = [], previous;
  for (const c of rows) {
    const t = c.time + source;
    if (t !== previous + step) closes = [];
    previous = t;
    closes.push(c.close);
    if (closes.length > warmup+1) closes.shift();
    if (t < first || t > to) continue;
    const point = [t,c.close];
    if (config && closes.length === warmup+1) {
      for (const period of [config.entryPeriod,config.trendPeriod]) {
        point.push(config.average(closes,period).at(-1));
      }
    }
    points.push(point);
  }
  // Earlier BTC prices are context only. Never calculate 15m signals from hourly bars.
  let hourlyUntil;
  if (step===900000 && to-from>31*86400000 && (!points.length || points[0][0]>from+3600000)) {
    const end = Math.floor(((points[0]?.[0] ?? (to+1))-1)/3600000)*3600000;
    try {
      const older=await load({...options,timeframe:'1h',from:Math.floor(from/3600000)*3600000-3600000,to:end-1});
      const prefix=older.filter(c=>c.closed && c.time+3600000>=from && c.time+3600000<=end)
        .map(c=>[c.time+3600000,c.close]);
      if(prefix.length) {
        hourlyUntil=prefix.at(-1)[0];
        points.unshift(...prefix);
      }
    } catch (error) { if(!points.length) throw error; }
  }
  const name = config?.average === ema ? 'EMA' : 'SMA';
  return {step, points, hourlyUntil, lines:config ? [name+config.entryPeriod,name+config.trendPeriod] : [],
    buffer:config?.buffer};
}
