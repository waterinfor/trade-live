import { TradeDatabase } from './database.mjs';
import {
  CoinbaseProvider,
  atr,
  backtest,
  bollinger,
  checkCandles,
  ema,
  loadCandles,
  macd,
  rsi,
} from '../TickWire/dist/index.js';


const provider = new CoinbaseProvider();
const store = new TradeDatabase();
const symbol = 'BTC/USD';
const timeframe = '1h';

console.log('=== 1. First Load vs Warm SQLite Cache (45d 1h BTC/USD) ===');
let coldFetches = 0;
const t0 = performance.now();
const candles = await loadCandles({
  provider,
  instrument: symbol,
  timeframe,
  from: '45d',
  store,
  onFetch: () => {
    coldFetches++;
  },
});
const coldMs = performance.now() - t0;

let warmFetches = 0;
const t1 = performance.now();
const cached = await loadCandles({
  provider,
  instrument: symbol,
  timeframe,
  from: '45d',
  store,
  onFetch: () => {
    warmFetches++;
  },
});
const warmMs = performance.now() - t1;

console.log({
  candlesLoaded: candles.length,
  cachedLoaded: cached.length,
  firstCandle: new Date(candles[0].time).toISOString(),
  lastClosedCandle: new Date(candles.at(-1).time).toISOString(),
  allClosed: candles.every((c) => c.closed),
  coldFetchCalls: coldFetches,
  coldMs: Number(coldMs.toFixed(1)),
  warmFetchCalls: warmFetches,
  warmMs: Number(warmMs.toFixed(1)),
});

console.log('\n=== 2. Series Quality Check ===');
const report = checkCandles(candles, timeframe);
console.log({
  count: report.count,
  gaps: report.gaps.length,
  duplicates: report.duplicates.length,
  unordered: report.unordered,
  misaligned: report.misaligned.length,
  formingInside: report.formingInside.length,
});

console.log('\n=== 3. Local Technical Indicators (Latest Closed Bar) ===');
const closes = candles.map((c) => c.close);
const rsi14 = rsi(closes, 14);
const macdVal = macd(closes);
const bbVal = bollinger(closes, { period: 20, stdDev: 2 });
const atr14 = atr(candles, 14);
const ema20 = ema(closes, 20);
const ema50 = ema(closes, 50);

console.log({
  lastClose: closes.at(-1),
  ema20: Number(ema20.at(-1).toFixed(2)),
  ema50: Number(ema50.at(-1).toFixed(2)),
  rsi14: Number(rsi14.at(-1).toFixed(2)),
  macd: {
    macd: Number(macdVal.at(-1).macd.toFixed(2)),
    signal: Number(macdVal.at(-1).signal.toFixed(2)),
    histogram: Number(macdVal.at(-1).histogram.toFixed(2)),
  },
  bollinger: {
    upper: Number(bbVal.at(-1).upper.toFixed(2)),
    middle: Number(bbVal.at(-1).middle.toFixed(2)),
    lower: Number(bbVal.at(-1).lower.toFixed(2)),
  },
  atr14: Number(atr14.at(-1).toFixed(2)),
});

console.log('\n=== 4. Zero-Lookahead Event-Driven Backtest (EMA20 > EMA50 & RSI14 < 65) ===');
const result = backtest({
  candles,
  initialCash: 10_000,
  strategy: (ctx) => {
    const window = ctx.lookback(60);
    if (window.length < 55) return;
    const c = window.map((x) => x.close);
    const fast = ema(c, 20).at(-1);
    const slow = ema(c, 50).at(-1);
    const r = rsi(c, 14).at(-1);
    if (fast === undefined || slow === undefined || r === undefined) return;
    if (ctx.position === 0 && fast > slow && r < 65) {
      ctx.buy();
    } else if (ctx.position > 0 && (fast < slow || r > 75)) {
      ctx.sell();
    }
  },
});

console.log({
  initialCash: result.metrics.initialCash,
  finalEquity: Number(result.metrics.finalEquity.toFixed(2)),
  totalReturnPct: Number((result.metrics.totalReturn * 100).toFixed(2)),
  maxDrawdownPct: Number((result.metrics.maxDrawdown * 100).toFixed(2)),
  sharpe: Number(result.metrics.sharpe.toFixed(2)),
  winRatePct: Number((result.metrics.winRate * 100).toFixed(2)),
  roundTrips: result.metrics.trades,
  totalFees: Number(result.metrics.totalFees.toFixed(2)),
  exposurePct: Number((result.metrics.exposure * 100).toFixed(2)),
});
