import { pathToFileURL } from 'node:url';
import { GateioClient, GateioFuturesProvider } from '../TickWire/dist/index.js';
import { prepareSignal, hourlyStrategies } from '../resident/signal.mjs';
import { FUTURES_COSTS } from './futures-optimizer.mjs';
import { TradeDatabase } from './database.mjs';
import { paperFeeRate, paperLegs, paperSlippage, zecLots } from './paper-settings.mjs';

export { hourlyStrategies };

function midpoint(q, now) {
  if (!(q.bid > 0 && q.ask >= q.bid && Number.isFinite(q.ask)) ||
      !Number.isFinite(q.time) || Math.abs(now - q.time) > 60_000) throw Error('Missing or stale futures quote');
  return (q.bid + q.ask) / 2;
}

function executionPrice(q, side) {
  return side > 0 ? q.ask * (1 + paperSlippage) : q.bid * (1 - paperSlippage);
}

export async function tickHourly(base, store, provider, client, clock = Date.now, candleOptions) {
  if (!Object.hasOwn(hourlyStrategies, base)) throw Error('Unknown hourly strategy: ' + base);
  const {multiplier:expectedMultiplier, lotStep} = hourlyStrategies[base];
  const symbol = base + '/USDT';
  const prefix = base.toLowerCase() + '1h';
  const signal = await prepareSignal(prefix,store,provider,clock,{paper:true,live:candleOptions});
  if (!signal) return;
  const {previous,held,side,close,end,missed,commit} = signal;
  let position = held;
  let cash = previous?.cash_usdt ?? FUTURES_COSTS.initialCash;
  let mark = close, btcReference = null;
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
  commit(at => {
    store.db.prepare('INSERT INTO '+prefix+'_decisions VALUES(?,?,?,?,?,?,?,?,?)')
      .run(end,at,close,side,position,cash,cash+position*mark,missed,btcReference);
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
  try { await tickHourly(process.argv[2] ?? 'ZEC',store,new GateioFuturesProvider({retries:0}),new GateioClient(),Date.now,{}); } finally { store.db.close(); }
}
