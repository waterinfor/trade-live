import { pathToFileURL } from 'node:url';
import { ema, sma, GateioClient, GateioFuturesProvider, loadCandles } from '../TickWire/dist/index.js';
import { dualMaTarget, FUTURES_COSTS } from './futures-optimizer.mjs';
import { TradeDatabase } from './database.mjs';
import { paperFeeRate, paperLegs, paperSlippage, zecLots } from './paper-settings.mjs';

export const hourlyStrategies = {
  ZEC: {average:ema, entryPeriod:25, trendPeriod:30, buffer:0.0035, multiplier:0.01, lotStep:1},
  ETH: {average:ema, entryPeriod:80, trendPeriod:300, buffer:0.0035, multiplier:0.01, lotStep:0.1},
  SOL: {average:sma, entryPeriod:30, trendPeriod:300, buffer:0.0035, multiplier:1, lotStep:0.1},
  XRP: {average:sma, entryPeriod:30, trendPeriod:60, buffer:0.0025, multiplier:10, lotStep:0.1},
};
const hour = 3_600_000;
const lastBar = now => Math.floor(now / hour) * hour - hour;

function midpoint(q, now) {
  if (!(q.bid > 0 && q.ask >= q.bid && Number.isFinite(q.ask)) ||
      !Number.isFinite(q.time) || Math.abs(now - q.time) > 60_000) throw Error('Missing or stale futures quote');
  return (q.bid + q.ask) / 2;
}

function executionPrice(q, side) {
  return side > 0 ? q.ask * (1 + paperSlippage) : q.bid * (1 - paperSlippage);
}

export async function tickHourly(base, store, provider, client, clock = Date.now) {
  if (!Object.hasOwn(hourlyStrategies, base)) throw Error('Unknown hourly strategy: ' + base);
  const {average, entryPeriod, trendPeriod, buffer, multiplier:expectedMultiplier, lotStep} = hourlyStrategies[base];
  const warmup = Math.max(300, trendPeriod * (average === ema ? 8 : 1));
  const symbol = base + '/USDT';
  const prefix = base.toLowerCase() + '1h';
  const positionColumn = 'position_' + base.toLowerCase();
  const end = lastBar(clock());
  const checkpoint = store.db.prepare('SELECT * FROM '+prefix+'_decisions ORDER BY bar_time DESC LIMIT 1');
  const previous = checkpoint.get();
  if (previous && previous.bar_time >= end) return;
  const first = previous ? previous.bar_time + hour : end;
  const start = first - warmup * hour;
  const rows = await loadCandles({ provider, instrument: symbol, timeframe: '1h', from: start, to: end, store });
  if (rows.length !== (end-start)/hour + 1 || rows.some((c,i) => !c.closed || c.time !== start+i*hour)) {
    throw Error('Incomplete closed hourly candles for ' + symbol);
  }
  const closes = rows.map(r => r.close);
  const entry = average(closes,entryPeriod), trend = average(closes,trendPeriod);
  const held = previous?.[positionColumn] ?? 0;
  let side = Math.sign(held);
  for (let i = warmup; i < rows.length; i++) {
    side = dualMaTarget(side,closes[i],closes[i-1],trend[i],entry[i]*(1+buffer),entry[i]*(1-buffer),
      entry[i-1]*(1+buffer),entry[i-1]*(1-buffer),true);
  }
  let position = held;
  let cash = previous?.cash_usdt ?? FUTURES_COSTS.initialCash;
  let mark = closes.at(-1), btcReference = null;
  const fills = [];
  const fixed = base === 'ZEC';
  if (side !== Math.sign(held) || (fixed && held !== side * zecLots * expectedMultiplier)) {
    const [quote, btc, spec] = await Promise.all([
      provider.getQuote(symbol),
      side && !fixed ? provider.getQuote('BTC/USDT') : null,
      side ? (lotStep === 1 ? client.publicGet('/api/v4/futures/usdt/contracts/' + base + '_USDT')
        : decimalContract(base)) : null,
    ]);
    mark = midpoint(quote,clock());
    position = 0;
    if (side) {
      if (!fixed) btcReference = midpoint(btc,clock());
      const multiplier = Number(spec.quanto_multiplier), min = Number(spec.order_size_min), max = Number(spec.order_size_max);
      if (multiplier !== expectedMultiplier || min !== lotStep || !(max >= min) || (lotStep < 1 && spec.enable_decimal !== true)) throw Error('Unexpected contract specification: ' + symbol);
      const lots = fixed ? zecLots :
        Number((Math.floor(0.001 * btcReference / (executionPrice(quote,side) * multiplier * lotStep)) * lotStep).toPrecision(15));
      if (lots > max) throw Error(symbol + ' position exceeds contract order limit');
      if (lots >= min) position = side * Number((lots * multiplier).toPrecision(15));
    }
    for (const quantity of paperLegs(held,position)) {
      const price = executionPrice(quote,Math.sign(quantity));
      const fee = Math.abs(quantity) * price * paperFeeRate;
      cash -= quantity * price + fee;
      fills.push({ quantity,price,fee });
    }
  }
  const at = clock();
  if (lastBar(at) !== end) throw Error('New hourly candle closed during evaluation');
  store.transaction(() => {
    if (checkpoint.get()?.bar_time !== previous?.bar_time) return;
    store.db.prepare('INSERT INTO '+prefix+'_decisions VALUES(?,?,?,?,?,?,?,?,?)')
      .run(end,at,closes.at(-1),side,position,cash,cash+position*mark,(end-first)/hour,btcReference);
    const add = store.db.prepare('INSERT INTO '+prefix+'_fills VALUES(?,?,?,?,?,?)');
    fills.forEach((f,i) => add.run(end,i,at,f.quantity,f.price,f.fee));
  });
}

async function decimalContract(base) {
  const res = await fetch('https://api.gateio.ws/api/v4/futures/usdt/contracts/' + base + '_USDT',
    {headers:{'X-Gate-Size-Decimal':'1'},signal:AbortSignal.timeout(15000)});
  if (!res.ok) throw Error('Gate contract metadata: HTTP ' + res.status);
  return res.json();
}

export const tickZec = (store, provider, client, clock) => tickHourly('ZEC',store,provider,client,clock);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = new TradeDatabase();
  try { await tickHourly(process.argv[2] ?? 'ZEC',store,new GateioFuturesProvider(),new GateioClient()); } finally { store.db.close(); }
}
