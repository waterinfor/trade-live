import { ema, GateioFuturesProvider, loadCandles } from '../TickWire/dist/index.js';
import { dualMaTarget, FUTURES_COSTS } from './futures-optimizer.mjs';
import { TradeDatabase } from './database.mjs';
import { pathToFileURL } from 'node:url';
import { btcUnit, paperFeeRate, paperLegs, paperSlippage } from './paper-settings.mjs';

const symbol = 'BTC/USDT';
const buffer = 0.0035;
const hour = 3_600_000;

export async function tickBtc(strategy, store, provider, clock = Date.now) {
  if (!['btc15', 'btc6h'].includes(strategy)) throw Error('Unknown BTC paper strategy');
  const sixHour = strategy === 'btc6h';
  const step = sixHour ? 6 * hour : hour / 4;
  const sourceStep = sixHour ? hour : step;
  const latest = store.db.prepare(`SELECT * FROM ${strategy}_decisions ORDER BY bar_time DESC LIMIT 1`);
  const now = clock();
  const end = Math.floor(now / step) * step - step;
  const previous = latest.get();
  if (previous && previous.bar_time >= end) return;
  const firstSignal = previous ? previous.bar_time + step : end;
  const start = firstSignal - 800 * step;
  const candles = await loadCandles({ provider, instrument: symbol, timeframe: sixHour ? '1h' : '15m',
    from: start, to: end + step - sourceStep, store });
  if (candles.length !== (end + step - start) / sourceStep ||
      candles.some((c,i) => !c.closed || c.time !== start + i * sourceStep)) {
    throw Error('Incomplete closed candles for ' + strategy);
  }
  // The strategy only needs the final hourly close of each UTC-aligned six-hour block.
  const closes = candles.filter((_,i) => (i + 1) % (step / sourceStep) === 0).map(c => c.close);
  const entry = ema(closes,80);
  const trend = ema(closes,100);
  const oldPosition = previous?.position_btc ?? 0;
  let side = Math.sign(oldPosition);
  for (let i = 800; i < closes.length; i++) {
    side = dualMaTarget(side,closes[i],closes[i-1],trend[i],entry[i]*(1+buffer),
      entry[i]*(1-buffer),entry[i-1]*(1+buffer),entry[i-1]*(1-buffer),true);
  }
  const target = side * btcUnit;
  const legs = [];
  let cash = previous?.cash_usdt ?? FUTURES_COSTS.initialCash;
  let mark = closes.at(-1);
  if (oldPosition !== target) {
    const quote = await provider.getQuote(symbol);
    if (!(quote.bid > 0 && quote.ask >= quote.bid) || !Number.isFinite(quote.ask) ||
        !Number.isFinite(quote.time) || Math.abs(clock() - quote.time) > 60_000) {
      throw Error('Missing or stale quote; checkpoint unchanged');
    }
    mark = (quote.bid + quote.ask) / 2;
    for (const qty of paperLegs(oldPosition,target)) {
      const price = qty > 0 ? quote.ask * (1 + paperSlippage) : quote.bid * (1 - paperSlippage);
      const fee = Math.abs(qty) * price * paperFeeRate;
      cash -= qty * price + fee;
      legs.push({ qty, price, fee });
    }
  }
  const at = clock();
  if (Math.floor(at / step) * step - step !== end) throw Error('New bar closed during evaluation; retry');
  store.transaction(() => {
    if (latest.get()?.bar_time !== previous?.bar_time) return;
    store.db.prepare(`INSERT INTO ${strategy}_decisions VALUES(?,?,?,?,?,?,?)`)
      .run(end,at,closes.at(-1),target,cash,cash + target * mark,(end-firstSignal)/step);
    const insert = store.db.prepare(`INSERT INTO ${strategy}_fills VALUES(?,?,?,?,?,?)`);
    legs.forEach((leg,i) => insert.run(end,i,at,leg.qty,leg.price,leg.fee));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = new TradeDatabase();
  try { await tickBtc(process.argv[2] ?? 'btc15',store,new GateioFuturesProvider()); }
  finally { store.db.close(); }
}
