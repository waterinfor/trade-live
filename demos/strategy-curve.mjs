import { ema, loadCandles } from '../TickWire/dist/index.js';
import { hourlyStrategies } from './zec1h-paper.mjs';

export async function strategyCurve(provider,store,base,from,to,strategy,load = loadCandles) {
  const btc = base === 'BTC';
  const step = btc ? (strategy === 'btc6h' ? 21600000 : 900000) : 3600000;
  const source = Math.min(step,3600000);
  const config = btc ? {average:ema,entryPeriod:80,trendPeriod:100,buffer:0.0035}
    : Object.hasOwn(hourlyStrategies,base) ? hourlyStrategies[base] : null;
  const warmup = config ? Math.max(300,config.trendPeriod * (config.average === ema ? 8 : 1)) : 0;
  const first = Math.floor(from/step)*step;
  const last = Math.floor(to/step)*step;
  const options = {provider,store,instrument:base + '/USDT',timeframe:source === 900000 ? '15m' : '1h',
    from:first-step, to:last-source};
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
  const name = config?.average === ema ? 'EMA' : 'SMA';
  return {step, points, lines:config ? [name+config.entryPeriod,name+config.trendPeriod] : [],
    buffer:config?.buffer};
}
