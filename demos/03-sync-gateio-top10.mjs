import { TradeDatabase } from './database.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  GateioClient,
  GateioProvider,
  backtest,
  ema,
  loadCandles,
  rsi,
} from '../TickWire/dist/index.js';

const keyPath = fileURLToPath(new URL('../gateio-key.txt', import.meta.url));

const lines = (await readFile(keyPath, 'utf8'))
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter(Boolean);
const [apiKey, apiSecret] = lines;

const client = new GateioClient({ apiKey, apiSecret });
const gateio = new GateioProvider();
const store = new TradeDatabase();

console.log('=== 1. Gate.io API Key Permissions & Account Info ===');
const account = await client.inspectAccount();
console.log({
  maskedKey: account.maskedKey,
  userId: account.userId,
  feeTier: account.feeTier,
  spotBalances: account.spotBalances,
  openSpotOrderGroups: account.openSpotOrderGroups,
  futuresUsdt: account.futuresUsdt,
});
console.table(
  account.permissions.map((p) => ({
    scope: p.scope,
    label: p.label,
    granted: p.granted,
    detail: p.detail,
  })),
);

console.log('\n=== 2. Discovering Gate.io Top 10 USDT Spot Pairs by 24h Volume ===');
const topEx = await client.topSpotTickers({ limit: 10, quote: 'USDT', excludeStablecoins: true });
const topRaw = await client.topSpotTickers({ limit: 10, quote: 'USDT', excludeStablecoins: false });
console.log('Excluded stablecoin pairs (default view):', topEx.excludedStablecoins);
console.table(
  topEx.tickers.map((t) => ({
    rank: t.rank,
    symbol: t.symbol,
    last: t.last,
    changePct24h: Number(t.changePct24h.toFixed(2)),
    quoteVolUSDT: Math.round(t.quoteVolume),
  })),
);

// Cache unique pairs across both filtered Top 10 and raw Top 10 (includes USDC/USDT, FDUSD/USDT)
const uniqueSymbols = [...new Set([...topEx.tickers, ...topRaw.tickers].map((t) => t.symbol))];
console.log(`\n=== 3. Syncing 1-Year (365d) 1d, 4h & 1h Candles for ${uniqueSymbols.length} Pairs into SQLite ===`);

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function spawn() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, spawn));
  return results;
}

const syncStats = await runWithConcurrency(uniqueSymbols, 3, async (symbol) => {
  const t0 = performance.now();
  const [c1d, c4h, c1h] = await Promise.all([
    loadCandles({ provider: gateio, instrument: symbol, timeframe: '1d', from: '365d', store }),
    loadCandles({ provider: gateio, instrument: symbol, timeframe: '4h', from: '365d', store }),
    loadCandles({ provider: gateio, instrument: symbol, timeframe: '1h', from: '365d', store }),
  ]);
  return {
    symbol,
    bars1d: c1d.length,
    bars4h: c4h.length,
    bars1h: c1h.length,
    ms: Math.round(performance.now() - t0),
    candles1h: c1h,
  };
});

const bySymbol = new Map(syncStats.map((s) => [s.symbol, s]));
console.table(
  syncStats.map(({ symbol, bars1d, bars4h, bars1h, ms }) => ({ symbol, bars1d, bars4h, bars1h, syncMs: ms })),
);

console.log('\n=== 4. 1-Year Strategy Backtest on Top 10 Non-Stablecoin Pairs (1h, EMA20/EMA50 + RSI<65 / >75) ===');
const rows = [];
for (const t of topEx.tickers) {
  const candles = bySymbol.get(t.symbol).candles1h;
  const res = backtest({
    candles,
    initialCash: 10_000,
    feeRate: 0.001,
    slippage: 0.0005,
    strategy: (ctx) => {
      const win = ctx.lookback(60);
      if (win.length < 55) return;
      const c = win.map((x) => x.close);
      const fast = ema(c, 20).at(-1);
      const slow = ema(c, 50).at(-1);
      const r = rsi(c, 14).at(-1);
      if (fast === undefined || slow === undefined || r === undefined) return;
      if (ctx.position === 0 && fast > slow && r < 65) ctx.buy();
      else if (ctx.position > 0 && (fast < slow || r > 75)) ctx.sell();
    },
  });
  const firstClose = candles[0]?.close ?? 1;
  const lastClose = candles.at(-1)?.close ?? firstClose;
  const buyHoldPct = ((lastClose - firstClose) / firstClose) * 100;
  const stratPct = res.metrics.totalReturn * 100;
  rows.push({
    rank: t.rank,
    symbol: t.symbol,
    bars1h: candles.length,
    finalEquity: Number(res.metrics.finalEquity.toFixed(2)),
    strategyPct: Number(stratPct.toFixed(2)),
    buyHoldPct: Number(buyHoldPct.toFixed(2)),
    alphaPct: Number((stratPct - buyHoldPct).toFixed(2)),
    maxDdPct: Number((res.metrics.maxDrawdown * 100).toFixed(2)),
    sharpe: Number(res.metrics.sharpe.toFixed(2)),
    winRatePct: Number((res.metrics.winRate * 100).toFixed(1)),
    trades: res.metrics.trades,
  });
}

console.table(rows);
