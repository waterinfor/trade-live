import { GateioFuturesProvider } from '../TickWire/dist/index.js';
import { prepareSignal } from '../resident/signal.mjs';
import { FUTURES_COSTS } from './futures-optimizer.mjs';
import { TradeDatabase } from './database.mjs';
import { pathToFileURL } from 'node:url';
import { btcUnit, paperFeeRate, paperLegs, paperSlippage } from './paper-settings.mjs';

const symbol = 'BTC/USDT';

export async function tickBtc(strategy, store, provider, clock = Date.now, candleOptions) {
  if (!['btc15', 'btc6h', 'btc8h'].includes(strategy)) throw Error('Unknown BTC paper strategy');
  if (strategy === 'btc8h' && !store.db.prepare('SELECT 1 FROM btc8h_decisions LIMIT 1').get())
    throw Error('BTC 8h paper requires a verified handoff');
  const signal = await prepareSignal(strategy,store,provider,clock,{paper:true,live:candleOptions});
  if (!signal) return;
  const {previous,held:oldPosition,side,close,end,missed,commit} = signal;
  const target = side * btcUnit;
  const legs = [];
  let cash = previous?.cash_usdt ?? FUTURES_COSTS.initialCash;
  let mark = close;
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
  commit(at => {
    store.db.prepare(`INSERT INTO ${strategy}_decisions VALUES(?,?,?,?,?,?,?)`)
      .run(end,at,close,target,cash,cash + target * mark,missed);
    const insert = store.db.prepare(`INSERT INTO ${strategy}_fills VALUES(?,?,?,?,?,?)`);
    legs.forEach((leg,i) => insert.run(end,i,at,leg.qty,leg.price,leg.fee));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = new TradeDatabase();
  try { await tickBtc(process.argv[2] ?? 'btc15',store,new GateioFuturesProvider({retries:0}),Date.now,{}); }
  finally { store.db.close(); }
}
