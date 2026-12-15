import { TradeDatabase } from './database.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { GateioClient, GateioFuturesProvider } from '../TickWire/dist/index.js';
import { optimizeAllFutures } from './futures-optimizer.mjs';

const keyPath = fileURLToPath(new URL('../gateio-key.txt', import.meta.url));

let creds = {};
try {
  const lines = (await readFile(keyPath, 'utf8')).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length >= 2) creds = { apiKey: lines[0], apiSecret: lines[1] };
} catch {
  // optional
}

const client = new GateioClient(creds);
const provider = new GateioFuturesProvider();
const store = new TradeDatabase();

console.log('=== Running Dense 14x14 Dual-MA & Built-in Strategy Optimization on Gate.io Top 5 Perps ===');
const report = await optimizeAllFutures({ client, provider, store });
console.log(`Completed in ${report.computeMs} ms (parity verified against TickWire backtest).`);

console.log('\n=== 1. Built-in Bidirectional Strategy (EMA + RSI) Optimal Parameters ===');
console.table(
  report.matrix.map((r) => ({
    symbol: r.symbol,
    tf: r.timeframe,
    bars: `${r.candlesCount} (${r.spanDays}d)`,
    defaultPct: Number(r.builtin.defaultMetrics.strategyPct.toFixed(2)),
    bestParams: r.builtin.bestLabel,
    bestPct: Number(r.builtin.bestMetrics.strategyPct.toFixed(2)),
    longPnl: Number(r.builtin.bestMetrics.longPnl.toFixed(1)),
    shortPnl: Number(r.builtin.bestMetrics.shortPnl.toFixed(1)),
    maxDdPct: Number(r.builtin.bestMetrics.maxDrawdownPct.toFixed(1)),
    sharpe: Number(r.builtin.bestMetrics.sharpe.toFixed(2)),
    trades: r.builtin.bestMetrics.trades,
  })),
);

console.log('\n=== 2. Dual-MA (20/60 -> Dense N1/N2) Per-Contract & Per-Timeframe Comparison ===');
console.table(
  report.matrix.map((r) => ({
    symbol: r.symbol,
    tf: r.timeframe,
    base20_60: Number(r.custom6020.baselineMetrics.strategyPct.toFixed(2)) + '%',
    pureDualMa: `${r.custom6020.pureBestLabel} (${r.custom6020.pureBestMetrics.strategyPct.toFixed(1)}%)`,
    sepDualMa: `${r.custom6020.pureSepLabel} (${r.custom6020.pureSepMetrics.strategyPct.toFixed(1)}%)`,
    fullBest: `${r.custom6020.bestLabel} (${r.custom6020.bestMetrics.strategyPct.toFixed(1)}%)`,
    longPnl: Number(r.custom6020.bestMetrics.longPnl.toFixed(1)),
    shortPnl: Number(r.custom6020.bestMetrics.shortPnl.toFixed(1)),
    maxDdPct: Number(r.custom6020.bestMetrics.maxDrawdownPct.toFixed(1)),
    trades: r.custom6020.bestMetrics.trades,
  })),
);

console.log('\n=== 3. Per-Contract Overall Champions Across All Timeframes ===');
console.table(
  report.contractSummaries.map((s) => ({
    symbol: s.symbol,
    buyHold1y: `${s.buyHold1yPct.toFixed(1)}%`,
    base20_60Best: `${s.bestCustomBaseline.timeframe} SMA 20/60 (${s.bestCustomBaseline.metrics.strategyPct.toFixed(1)}%)`,
    pureDualMaBest: `${s.bestCustomPure.timeframe} ${s.bestCustomPure.label} (${s.bestCustomPure.metrics.strategyPct.toFixed(1)}%)`,
    fullCustomBest: `${s.bestCustom.timeframe} ${s.bestCustom.label} (${s.bestCustom.metrics.strategyPct.toFixed(1)}%)`,
    builtinBest: `${s.bestBuiltin.timeframe} ${s.bestBuiltin.label} (${s.bestBuiltin.metrics.strategyPct.toFixed(1)}%)`,
  })),
);
