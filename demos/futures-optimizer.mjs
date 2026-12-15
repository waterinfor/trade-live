import { backtest, ema, rsi, sma, loadCandles } from '../TickWire/dist/index.js';

export const FUTURES_TIMEFRAMES = ['15m', '30m', '1h', '1d'];
export const FUTURES_COSTS = {
  initialCash: 10_000,
  feeRate: 0.00075, // Gate.io USDT perpetual taker fee
  slippage: 0.0003,
};

export const N1_LIST = [5, 7, 10, 12, 15, 18, 20, 25, 30, 35, 40, 50, 60, 80];
export const N2_LIST = [20, 30, 40, 50, 60, 75, 90, 100, 120, 150, 180, 200, 250, 300];

const PRESET_EMA_PERIODS = [...new Set([...N1_LIST, ...N2_LIST, 8, 26])].sort((a, b) => a - b);
const PRESET_SMA_PERIODS = [...new Set([...N1_LIST, ...N2_LIST])].sort((a, b) => a - b);

export function precomputeSeries(candles) {
  const closes = candles.map((c) => c.close);
  const emaMap = new Map();
  const smaMap = new Map();
  for (const p of PRESET_EMA_PERIODS) emaMap.set(p, ema(closes, p));
  for (const p of PRESET_SMA_PERIODS) smaMap.set(p, sma(closes, p));
  return { closes, rsi14: rsi(closes, 14), emaMap, smaMap };
}

function getMa(pre, maType, period) {
  const map = maType === 'EMA' ? pre.emaMap : pre.smaMap;
  let arr = map.get(period);
  if (!arr) {
    arr = maType === 'EMA' ? ema(pre.closes, period) : sma(pre.closes, period);
    map.set(period, arr);
  }
  return arr;
}

export function splitLongShort(trades) {
  let longTrades = 0;
  let longWins = 0;
  let longPnl = 0;
  let shortTrades = 0;
  let shortWins = 0;
  let shortPnl = 0;
  for (const t of trades) {
    if (t.side === 'short') {
      shortTrades++;
      if (t.pnl > 0) shortWins++;
      shortPnl += t.pnl;
    } else {
      longTrades++;
      if (t.pnl > 0) longWins++;
      longPnl += t.pnl;
    }
  }
  return {
    longTrades,
    longWinRatePct: longTrades ? (longWins / longTrades) * 100 : 0,
    longPnl,
    shortTrades,
    shortWinRatePct: shortTrades ? (shortWins / shortTrades) * 100 : 0,
    shortPnl,
  };
}

export function downsample(points, maxPoints = 110) {
  if (points.length <= maxPoints) return points;
  const out = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) out.push(points[Math.round(i * step)]);
  return out;
}

export function formatMetrics(candles, res) {
  const firstClose = candles[0]?.close ?? 1;
  const lastClose = candles.at(-1)?.close ?? firstClose;
  const buyHoldPct = ((lastClose - firstClose) / firstClose) * 100;
  const strategyPct = res.metrics.totalReturn * 100;
  return {
    initialCash: res.metrics.initialCash,
    finalEquity: res.metrics.finalEquity,
    strategyPct,
    buyHoldPct,
    alphaPct: strategyPct - buyHoldPct,
    maxDrawdownPct: res.metrics.maxDrawdown * 100,
    sharpe: res.metrics.sharpe,
    winRatePct: res.metrics.winRate * 100,
    trades: res.metrics.trades,
    totalFees: res.metrics.totalFees,
    exposurePct: res.metrics.exposure * 100,
    ...splitLongShort(res.trades),
  };
}

/**
 * Strategy 1: Built-in EMA + RSI Bidirectional Strategy.
 */
export function runBuiltinBidirectional(candles, pre, params, costs = FUTURES_COSTS) {
  const {
    fastPeriod = 20,
    slowPeriod = 50,
    rsiBuyMax = 65,
    rsiSellMin = 75,
    mode = 'both',
  } = params;
  const fastArr = getMa(pre, 'EMA', fastPeriod);
  const slowArr = getMa(pre, 'EMA', slowPeriod);
  const useRsi = !(rsiBuyMax === 100 && rsiSellMin === 101);
  const rsiArr = pre.rsi14;
  const shortRsiMin = 100 - rsiBuyMax;
  const shortCoverRsi = 100 - rsiSellMin;

  return backtest({
    candles,
    initialCash: costs.initialCash,
    feeRate: costs.feeRate,
    slippage: costs.slippage,
    allowShort: mode !== 'long',
    strategy: (ctx) => {
      const i = ctx.index;
      const f = fastArr[i];
      const s = slowArr[i];
      const r = rsiArr[i];
      if (f === undefined || s === undefined || (useRsi && r === undefined)) return;

      const longSignal = f > s && (!useRsi || r < rsiBuyMax);
      const longExit = f < s || (useRsi && r > rsiSellMin);
      const shortSignal = f < s && (!useRsi || r > shortRsiMin);
      const shortExit = f > s || (useRsi && r < shortCoverRsi);

      let closed = false;
      if (ctx.position > 0 && longExit) {
        ctx.close();
        closed = true;
      } else if (ctx.position < 0 && shortExit) {
        ctx.close();
        closed = true;
      }

      if (ctx.position === 0 || closed) {
        if (mode !== 'short' && longSignal) ctx.buy();
        else if (mode !== 'long' && shortSignal) ctx.short();
      }
    },
  });
}

export function dualMaTarget(side, close, prevClose, trend, upper, lower, prevUpper, prevLower, requireCross, mode = 'both') {
  if (side > 0 && close >= lower) return 1;
  if (side < 0 && close <= upper) return -1;
  if (mode !== 'short' && close > trend && close > upper && (!requireCross || prevClose <= prevUpper)) return 1;
  if (mode !== 'long' && close < trend && close < lower && (!requireCross || prevClose >= prevLower)) return -1;
  return 0;
}

/**
 * Strategy 2: Custom Dual-MA Trend-Filtered Breakout Bidirectional Strategy.
 * - Above Trend MA (N2): Long only. Open long on crossing/above Entry MA (N1), close long below Entry MA.
 * - Below Trend MA (N2): Short only. Open short on crossing/below Entry MA (N1), cover short above Entry MA.
 */
export function runCustomMa6020(candles, pre, params, costs = FUTURES_COSTS) {
  const {
    maType = 'SMA',
    entryPeriod = 20,
    trendPeriod = 60,
    bufferPct = 0,
    requireCross = true,
    mode = 'both',
  } = params;
  const entryArr = getMa(pre, maType, entryPeriod);
  const trendArr = getMa(pre, maType, trendPeriod);

  return backtest({
    candles,
    initialCash: costs.initialCash,
    feeRate: costs.feeRate,
    slippage: costs.slippage,
    allowShort: mode !== 'long',
    strategy: (ctx) => {
      const i = ctx.index;
      if (i < 1) return;
      const eMa = entryArr[i];
      const prevEMa = entryArr[i - 1];
      const tMa = trendArr[i];
      if (eMa === undefined || prevEMa === undefined || tMa === undefined) return;

      const close = candles[i].close;
      const prevClose = candles[i - 1].close;
      const upper = eMa * (1 + bufferPct);
      const lower = eMa * (1 - bufferPct);
      const prevUpper = prevEMa * (1 + bufferPct);
      const prevLower = prevEMa * (1 - bufferPct);

      const side = Math.sign(ctx.position);
      const target = dualMaTarget(side, close, prevClose, tMa, upper, lower, prevUpper, prevLower, requireCross, mode);
      if (side === target) return;
      if (side) ctx.close();
      if (target > 0) ctx.buy();
      if (target < 0) ctx.short();
    },
  });
}

/**
 * Zero-allocation scalar evaluator matching `runCustomMa6020` + `TickWire/backtest.ts` exactly
 * so 30,000+ (N1 x N2) dual-MA grid runs finish in ~1-2 seconds.
 */
function fastEvalCustomMa(candles, entryArr, trendArr, requireCross, bufferPct, costs = FUTURES_COSTS) {
  const { initialCash, feeRate, slippage } = costs;
  const EPS = 1e-12;
  let cash = initialCash;
  let pos = 0;
  let trades = 0;
  let pendingClose = false;
  let pendingBuy = false;
  let pendingShort = false;
  const n = candles.length;

  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const open = c.open;

    if (pos < -EPS && cash + pos * open <= 0) {
      cash = 0;
      pos = 0;
      trades++;
    }

    if (pendingClose) {
      if (pos > EPS) {
        const px = open * (1 - slippage);
        const notional = pos * px;
        cash += notional - notional * feeRate;
        pos = 0;
        trades++;
      } else if (pos < -EPS) {
        const px = open * (1 + slippage);
        const notional = -pos * px;
        cash = Math.max(0, cash - notional - notional * feeRate);
        pos = 0;
        trades++;
      }
      pendingClose = false;
    }

    if (pendingBuy) {
      if (pos >= -EPS) {
        const px = open * (1 + slippage);
        const qty = cash / (px * (1 + feeRate));
        if (qty > EPS) {
          const notional = qty * px;
          cash = Math.max(0, cash - notional - notional * feeRate);
          pos += qty;
        }
      }
      pendingBuy = false;
    }

    if (pendingShort) {
      if (pos <= EPS) {
        const px = open * (1 - slippage);
        const free = Math.max(0, cash + 2 * pos * px);
        const qty = free / (px * (1 + feeRate));
        if (qty > EPS) {
          const notional = qty * px;
          cash += notional - notional * feeRate;
          pos -= qty;
        }
      }
      pendingShort = false;
    }

    // Intra-bar 1x short liquidation check
    if (pos < -EPS && cash + pos * c.high <= 0) {
      cash = 0;
      pos = 0;
      trades++;
    }

    if (i >= 1) {
      const eMa = entryArr[i];
      const prevEMa = entryArr[i - 1];
      const tMa = trendArr[i];
      if (eMa !== undefined && prevEMa !== undefined && tMa !== undefined) {
        const close = c.close;
        const prevClose = candles[i - 1].close;
        const upper = eMa * (1 + bufferPct);
        const lower = eMa * (1 - bufferPct);
        const prevUpper = prevEMa * (1 + bufferPct);
        const prevLower = prevEMa * (1 - bufferPct);

        let closed = false;
        if (pos > EPS && close < lower) {
          pendingClose = true;
          closed = true;
        } else if (pos < -EPS && close > upper) {
          pendingClose = true;
          closed = true;
        }

        if (Math.abs(pos) <= EPS || closed) {
          if (close > tMa) {
            if (requireCross ? prevClose <= prevUpper && close > upper : close > upper) pendingBuy = true;
          } else if (close < tMa) {
            if (requireCross ? prevClose >= prevLower && close < lower : close < lower) pendingShort = true;
          }
        }
      }
    }

    if (i === n - 1) {
      if (pos > EPS) {
        const px = c.close * (1 - slippage);
        const notional = pos * px;
        cash += notional - notional * feeRate;
        pos = 0;
        trades++;
      } else if (pos < -EPS) {
        const px = c.close * (1 + slippage);
        const notional = -pos * px;
        cash = Math.max(0, cash - notional - notional * feeRate);
        pos = 0;
        trades++;
      }
    }
  }

  return { totalReturn: cash / initialCash - 1, trades };
}

function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function spawn() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  return Promise.all(Array.from({ length: Math.min(limit, items.length) }, spawn)).then(() => results);
}

const BUILTIN_FAST = [8, 12, 20, 30];
const BUILTIN_SLOW = [26, 50, 80, 120];
const BUILTIN_RSI = [
  [60, 75],
  [65, 75],
  [70, 80],
  [100, 101],
];

const CUSTOM_BUFFERS = [0, 0.0015, 0.0025, 0.0035];
const CUSTOM_CROSS = [true, false];
const CUSTOM_MA_TYPES = ['SMA', 'EMA'];

export function formatParamLabelBuiltin(p) {
  const rsiTxt = p.rsiBuyMax === 100 && p.rsiSellMin === 101 ? '无RSI过滤' : `RSI(${p.rsiBuyMax}/${p.rsiSellMin})`;
  return `EMA ${p.fastPeriod}/${p.slowPeriod} · ${rsiTxt}`;
}

export function formatParamLabelCustom(p) {
  const buf = p.bufferPct > 0 ? ` · 缓冲${(p.bufferPct * 100).toFixed(2)}%` : '';
  const cross = p.requireCross ? '突破' : '顺势';
  return `${p.maType} ${p.entryPeriod}/${p.trendPeriod} · ${cross}${buf}`;
}

export async function optimizeAllFutures({ client, provider, store }) {
  const t0 = performance.now();
  const top5 = await client.topFuturesTickers({ limit: 5 });

  const jobs = [];
  for (const contract of top5) {
    for (const tf of FUTURES_TIMEFRAMES) {
      jobs.push({ contract, tf });
    }
  }

  const loaded = await runWithConcurrency(jobs, 3, async ({ contract, tf }) => {
    const candles = await loadCandles({
      provider,
      instrument: contract.symbol,
      timeframe: tf,
      from: '365d',
      store,
    });
    return { contract, tf, candles };
  });

  const matrix = [];
  for (const { contract, tf, candles } of loaded) {
    const pre = precomputeSeries(candles);

    // -----------------------------------------------------------------------
    // 1. Strategy 1: Built-in Bidirectional (EMA + RSI)
    // -----------------------------------------------------------------------
    const defaultBuiltinParams = { fastPeriod: 20, slowPeriod: 50, rsiBuyMax: 65, rsiSellMin: 75, mode: 'both' };
    const defaultBuiltinRes = runBuiltinBidirectional(candles, pre, defaultBuiltinParams);
    const defaultBuiltinMetrics = formatMetrics(candles, defaultBuiltinRes);

    let bestBuiltin = null;
    let bestBuiltinFallback = null;
    for (const fastPeriod of BUILTIN_FAST) {
      for (const slowPeriod of BUILTIN_SLOW) {
        if (fastPeriod >= slowPeriod) continue;
        for (const [rsiBuyMax, rsiSellMin] of BUILTIN_RSI) {
          const params = { fastPeriod, slowPeriod, rsiBuyMax, rsiSellMin, mode: 'both' };
          const res = runBuiltinBidirectional(candles, pre, params);
          const candidate = { params, res };
          if (!bestBuiltinFallback || res.metrics.totalReturn > bestBuiltinFallback.res.metrics.totalReturn) {
            bestBuiltinFallback = candidate;
          }
          if (res.metrics.trades >= 3 && (!bestBuiltin || res.metrics.totalReturn > bestBuiltin.res.metrics.totalReturn)) {
            bestBuiltin = candidate;
          }
        }
      }
    }
    const chosenBuiltin = bestBuiltin ?? bestBuiltinFallback;
    const bestBuiltinMetrics = formatMetrics(candles, chosenBuiltin.res);

    // -----------------------------------------------------------------------
    // 2. Strategy 2: Dense 14 x 14 Dual-MA (N1 / N2) Optimization
    // -----------------------------------------------------------------------
    const baselineCustomParams = {
      maType: 'SMA',
      entryPeriod: 20,
      trendPeriod: 60,
      bufferPct: 0,
      requireCross: true,
      mode: 'both',
    };
    const baselineCustomRes = runCustomMa6020(candles, pre, baselineCustomParams);
    const baselineCustomMetrics = formatMetrics(candles, baselineCustomRes);

    let pureBestCand = null;
    let pureBestFallback = null;
    let pureSepCand = null;
    let fullBestCand = null;
    let fullBestFallback = null;
    const topByPair = new Map();

    for (const maType of CUSTOM_MA_TYPES) {
      for (const n1 of N1_LIST) {
        const entryArr = getMa(pre, maType, n1);
        for (const n2 of N2_LIST) {
          if (n1 >= n2 || n2 >= candles.length - 20) continue;
          const trendArr = getMa(pre, maType, n2);

          for (const requireCross of CUSTOM_CROSS) {
            for (const bufferPct of CUSTOM_BUFFERS) {
              const fastRes = fastEvalCustomMa(candles, entryArr, trendArr, requireCross, bufferPct);
              const params = { maType, entryPeriod: n1, trendPeriod: n2, bufferPct, requireCross, mode: 'both' };
              const item = { params, totalReturn: fastRes.totalReturn, trades: fastRes.trades };

              if (requireCross && bufferPct === 0) {
                if (!pureBestFallback || item.totalReturn > pureBestFallback.totalReturn) pureBestFallback = item;
                if (item.trades >= 3 && (!pureBestCand || item.totalReturn > pureBestCand.totalReturn)) pureBestCand = item;
                if (item.trades >= 3 && n2 >= n1 * 1.5 && (!pureSepCand || item.totalReturn > pureSepCand.totalReturn)) {
                  pureSepCand = item;
                }
              }

              if (!fullBestFallback || item.totalReturn > fullBestFallback.totalReturn) fullBestFallback = item;
              if (item.trades >= 3 && (!fullBestCand || item.totalReturn > fullBestCand.totalReturn)) {
                fullBestCand = item;
              }
              if (item.trades >= 3) {
                const pairKey = `${maType} ${n1}/${n2}`;
                const prev = topByPair.get(pairKey);
                if (!prev || item.totalReturn > prev.totalReturn) topByPair.set(pairKey, item);
              }
            }
          }
        }
      }
    }

    const chosenPure = pureBestCand ?? pureBestFallback ?? { params: baselineCustomParams, totalReturn: baselineCustomRes.metrics.totalReturn };
    const chosenSep = pureSepCand ?? chosenPure;
    const chosenFull = fullBestCand ?? fullBestFallback ?? chosenPure;

    // Run full TickWire backtest() on winners & verify fast evaluator parity
    const pureBestRes = runCustomMa6020(candles, pre, chosenPure.params);
    if (Math.abs(chosenPure.totalReturn - pureBestRes.metrics.totalReturn) > 1e-6) {
      throw new Error(`Fast eval mismatch on ${contract.symbol} ${tf} pureBest: ${chosenPure.totalReturn} vs ${pureBestRes.metrics.totalReturn}`);
    }
    const pureSepRes = runCustomMa6020(candles, pre, chosenSep.params);
    const fullBestRes = runCustomMa6020(candles, pre, chosenFull.params);
    if (Math.abs(chosenFull.totalReturn - fullBestRes.metrics.totalReturn) > 1e-6) {
      throw new Error(`Fast eval mismatch on ${contract.symbol} ${tf} fullBest: ${chosenFull.totalReturn} vs ${fullBestRes.metrics.totalReturn}`);
    }

    // Build 14 x 14 heatmap grid at the best winner's (maType, requireCross, bufferPct) slice
    const hmMa = chosenFull.params.maType;
    const hmCross = chosenFull.params.requireCross;
    const hmBuf = chosenFull.params.bufferPct;
    const heatmapGrid = N1_LIST.map((n1) => {
      const eArr = getMa(pre, hmMa, n1);
      return N2_LIST.map((n2) => {
        if (n1 >= n2 || n2 >= candles.length - 20) return null;
        const r = fastEvalCustomMa(candles, eArr, getMa(pre, hmMa, n2), hmCross, hmBuf);
        return Number((r.totalReturn * 100).toFixed(2));
      });
    });

    const top3Pairs = [...topByPair.values()]
      .sort((a, b) => b.totalReturn - a.totalReturn)
      .slice(0, 3)
      .map((x) => ({
        label: formatParamLabelCustom(x.params),
        params: x.params,
        pct: Number((x.totalReturn * 100).toFixed(2)),
        trades: x.trades,
      }));

    const spanDays =
      candles.length >= 2 ? Number(((candles.at(-1).time - candles[0].time) / 86_400_000).toFixed(1)) : 0;

    matrix.push({
      rank: contract.rank,
      symbol: contract.symbol,
      contract: contract.contract,
      last: contract.last,
      volume24hSettle: contract.volume24hSettle,
      timeframe: tf,
      candlesCount: candles.length,
      spanDays,
      firstDate: candles[0] ? new Date(candles[0].time).toISOString().slice(0, 10) : null,
      lastDate: candles.at(-1) ? new Date(candles.at(-1).time).toISOString().slice(0, 10) : null,
      builtin: {
        defaultParams: defaultBuiltinParams,
        defaultMetrics: defaultBuiltinMetrics,
        bestParams: chosenBuiltin.params,
        bestLabel: formatParamLabelBuiltin(chosenBuiltin.params),
        bestMetrics: bestBuiltinMetrics,
        bestEquity: downsample(chosenBuiltin.res.equity, 110),
      },
      custom6020: {
        baselineParams: baselineCustomParams,
        baselineLabel: formatParamLabelCustom(baselineCustomParams),
        baselineMetrics: baselineCustomMetrics,
        baselineEquity: downsample(baselineCustomRes.equity, 110),
        pureBestParams: chosenPure.params,
        pureBestLabel: `${chosenPure.params.maType} ${chosenPure.params.entryPeriod}/${chosenPure.params.trendPeriod}`,
        pureBestMetrics: formatMetrics(candles, pureBestRes),
        pureBestEquity: downsample(pureBestRes.equity, 110),
        pureSepParams: chosenSep.params,
        pureSepLabel: `${chosenSep.params.maType} ${chosenSep.params.entryPeriod}/${chosenSep.params.trendPeriod}`,
        pureSepMetrics: formatMetrics(candles, pureSepRes),
        bestParams: chosenFull.params,
        bestLabel: formatParamLabelCustom(chosenFull.params),
        bestMetrics: formatMetrics(candles, fullBestRes),
        bestEquity: downsample(fullBestRes.equity, 110),
        top3Pairs,
        heatmap: {
          maType: hmMa,
          requireCross: hmCross,
          bufferPct: hmBuf,
          n1List: N1_LIST,
          n2List: N2_LIST,
          grid: heatmapGrid,
        },
      },
    });
  }

  const contractSummaries = top5.map((c) => {
    const rows = matrix.filter((m) => m.symbol === c.symbol);
    const bestBuiltinRow = [...rows].sort((a, b) => b.builtin.bestMetrics.strategyPct - a.builtin.bestMetrics.strategyPct)[0];
    const bestPureRow = [...rows].sort((a, b) => b.custom6020.pureBestMetrics.strategyPct - a.custom6020.pureBestMetrics.strategyPct)[0];
    const bestCustomRow = [...rows].sort((a, b) => b.custom6020.bestMetrics.strategyPct - a.custom6020.bestMetrics.strategyPct)[0];
    const bestBaselineCustomRow = [...rows].sort(
      (a, b) => b.custom6020.baselineMetrics.strategyPct - a.custom6020.baselineMetrics.strategyPct,
    )[0];
    const row1h = rows.find((r) => r.timeframe === '1h') ?? rows[0];
    return {
      rank: c.rank,
      symbol: c.symbol,
      last: c.last,
      volume24hSettle: c.volume24hSettle,
      changePct24h: c.changePct24h,
      takerFeeRate: c.takerFeeRate,
      buyHold1yPct: row1h ? row1h.builtin.bestMetrics.buyHoldPct : 0,
      bestBuiltin: {
        timeframe: bestBuiltinRow.timeframe,
        label: bestBuiltinRow.builtin.bestLabel,
        params: bestBuiltinRow.builtin.bestParams,
        metrics: bestBuiltinRow.builtin.bestMetrics,
        equity: bestBuiltinRow.builtin.bestEquity,
      },
      bestCustomBaseline: {
        timeframe: bestBaselineCustomRow.timeframe,
        label: bestBaselineCustomRow.custom6020.baselineLabel,
        metrics: bestBaselineCustomRow.custom6020.baselineMetrics,
      },
      bestCustomPure: {
        timeframe: bestPureRow.timeframe,
        label: bestPureRow.custom6020.pureBestLabel,
        params: bestPureRow.custom6020.pureBestParams,
        metrics: bestPureRow.custom6020.pureBestMetrics,
        equity: bestPureRow.custom6020.pureBestEquity,
      },
      bestCustom: {
        timeframe: bestCustomRow.timeframe,
        label: bestCustomRow.custom6020.bestLabel,
        params: bestCustomRow.custom6020.bestParams,
        metrics: bestCustomRow.custom6020.bestMetrics,
        equity: bestCustomRow.custom6020.bestEquity,
      },
    };
  });

  const report = {
    version: 2,
    generatedAt: new Date().toISOString(),
    computeMs: Math.round(performance.now() - t0),
    costs: FUTURES_COSTS,
    timeframes: FUTURES_TIMEFRAMES,
    contracts: top5,
    contractSummaries,
    matrix,
  };

  store.saveReport(report);
  return report;
}
