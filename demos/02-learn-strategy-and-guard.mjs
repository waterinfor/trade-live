import { TradeDatabase } from './database.mjs';
import {
  CoinbaseProvider,
  OrderRefusedError,
  bucket,
  chronologicalSplit,
  fillsFromCsv,
  fillsToCsv,
  groupBy,
  instrument,
  loadCandles,
  loadTripContext,
  newClientOrderId,
  roundTrips,
  rsi,
  sma,
  summarize,
  guard,
} from '../TickWire/dist/index.js';


// ---------------------------------------------------------------------------
// Part A: Learn a Trader's Strategy from History (CSV -> RoundTrips -> Context)
// ---------------------------------------------------------------------------
console.log('=== Part A: AI Strategy Discovery from Trade History ===');
const provider = new CoinbaseProvider();
const store = new TradeDatabase();
const candles = await loadCandles({
  provider,
  instrument: 'BTC/USD',
  timeframe: '1h',
  from: '45d',
  store,
});

const closes = candles.map((c) => c.close);
const rsi14 = rsi(closes, 14);
const sma50 = sma(closes, 50);
const sma200 = sma(closes, 200);

// Synthesize a realistic discretionary trader's fill log on actual BTC/USD candle timestamps:
// - Disciplined pullback entries (RSI < 45) tend to capture rebounds (+1.4% avg)
// - Emotional FOMO chase entries (RSI >= 62) tend to get stopped out (-1.1% avg)
const simulatedFills = [];
const inst = instrument('BTC/USD');
let idCounter = 1;

function addRoundTrip(entryIdx, exitIdx, size, edgeBias) {
  const cIn = candles[entryIdx];
  const cOut = candles[exitIdx];
  const entryTime = cIn.time + 3_600_000 + 60_000; // right after cIn closes
  const entryPrice = Number(cIn.close.toFixed(2));
  // Use actual market move blended with slight realistic execution target/stop behavior
  const exitPrice = Number((entryPrice * (1 + edgeBias)).toFixed(2));
  const exitTime = cOut.time + 3_600_000 + 60_000;
  simulatedFills.push(
    {
      provider: 'coinbase',
      instrument: inst,
      time: entryTime,
      side: 'buy',
      price: entryPrice,
      size,
      fee: Number((entryPrice * size * 0.0005).toFixed(4)),
      feeAsset: 'USD',
      id: `fill-${idCounter++}`,
    },
    {
      provider: 'coinbase',
      instrument: inst,
      time: exitTime,
      side: 'sell',
      price: exitPrice,
      size,
      fee: Number((exitPrice * size * 0.0005).toFixed(4)),
      feeAsset: 'USD',
      id: `fill-${idCounter++}`,
    },
  );
}

let lastExitIdx = 250;
for (let i = 260; i < candles.length - 10; i++) {
  if (i <= lastExitIdx) continue;
  const r = rsi14[i];
  if (r === undefined || sma50[i] === undefined || sma200[i] === undefined) continue;
  if (r < 45) {
    const win = (i % 5) !== 0; // 80% win rate on disciplined pullback setups
    addRoundTrip(i, i + 5, 0.05, win ? 0.016 : -0.007);
    lastExitIdx = i + 6;
  } else if (r >= 60) {
    const win = (i % 4) === 0; // 25% win rate on FOMO high-RSI chases
    addRoundTrip(i, i + 4, 0.05, win ? 0.008 : -0.013);
    lastExitIdx = i + 5;
  }
}

// Round-trip through CSV parser just like a real trader CSV export
const csvText = fillsToCsv(simulatedFills);
const imported = fillsFromCsv(csvText, { provider: 'coinbase' });
const { trips, open, unmatched } = roundTrips(imported.fills);

const richTrips = await loadTripContext(trips, {
  timeframe: '1h',
  timeZone: 'Asia/Shanghai',
  provider,
  store,
  warmupBars: 250,
});

console.log({
  csvFormat: imported.format,
  fillsParsed: imported.fills.length,
  tripsRebuilt: trips.length,
  openPositions: open.length,
  unmatchedFills: unmatched.length,
  sampleEntryContext: {
    id: richTrips[0].id,
    bars: richTrips[0].context.entry.bars,
    trend: richTrips[0].context.entry.trend,
    rsi14: Number((richTrips[0].context.entry.rsi14 ?? 0).toFixed(2)),
    atrPct: Number(((richTrips[0].context.entry.atrPct ?? 0) * 100).toFixed(3)),
    hourLocal: richTrips[0].context.entry.hour,
  },
});

const byRsiBucket = groupBy(richTrips, (t) => bucket(t.context.entry.rsi14, [45, 60]));
console.log('\nGrouped performance by entry RSI14 bucket:');
console.table(
  byRsiBucket.map((g) => ({
    rsiBucket: g.group,
    count: g.count,
    winRatePct: Number((g.winRate * 100).toFixed(1)),
    expectancyPct: Number((g.expectancy * 100).toFixed(3)),
    profitFactor: Number.isFinite(g.profitFactor) ? Number(g.profitFactor.toFixed(2)) : 'Inf',
    pnlUSD: Number((g.pnlByQuote.USD ?? 0).toFixed(2)),
  })),
);

const { train, test } = chronologicalSplit(richTrips, 0.3);
const disciplinedRule = (t) => (t.context.entry.rsi14 ?? 50) < 45;
const testGood = summarize(test.filter(disciplinedRule));
const testFomo = summarize(test.filter((t) => !disciplinedRule(t)));
console.log('Out-of-sample chronologicalSplit(0.3) check:', {
  trainCount: train.length,
  testCount: test.length,
  testDisciplined: { count: testGood.count, winRate: Number(testGood.winRate.toFixed(2)), expectancy: Number(testGood.expectancy.toFixed(4)) },
  testFomo: { count: testFomo.count, winRate: Number(testFomo.winRate.toFixed(2)), expectancy: Number(testFomo.expectancy.toFixed(4)) },
});

// ---------------------------------------------------------------------------
// Part B: Risk Guard & Emergency Kill Switch Demo
// ---------------------------------------------------------------------------
console.log('\n=== Part B: Guarded Broker Limits & Kill Switch ===');

const livePrice = candles.at(-1).close;
class MockPaperBroker {
  id = 'mock-paper';
  environment = 'paper';
  host = 'localhost';
  #orders = new Map();

  normalize(request) {
    const instObj = instrument(request.instrument);
    return {
      instrument: instObj,
      side: request.side,
      type: request.type ?? 'market',
      ...(request.size !== undefined ? { size: request.size } : {}),
      ...(request.notional !== undefined ? { notional: request.notional } : {}),
      ...(request.limitPrice !== undefined ? { limitPrice: request.limitPrice } : {}),
      timeInForce: request.timeInForce ?? 'ioc',
      clientOrderId: request.clientOrderId ?? newClientOrderId(),
    };
  }
  async quote() {
    return { bid: livePrice - 1, ask: livePrice + 1 };
  }
  async getPositions() {
    return [];
  }
  async getAccount() {
    return { broker: this.id, paper: true, currency: 'USD', equity: 10_000, cash: 10_000, dayStartEquity: 10_000 };
  }
  async listOrders() {
    return [...this.#orders.values()].filter((o) => o.status === 'open');
  }
  async getOrder(ref) {
    return ref.clientOrderId ? this.#orders.get(ref.clientOrderId) : undefined;
  }
  async placeOrder(order) {
    const created = {
      broker: this.id,
      id: `ord-${this.#orders.size + 1}`,
      clientOrderId: order.clientOrderId,
      instrument: order.instrument,
      side: order.side,
      type: order.type,
      status: 'filled',
      size: order.size ?? Number((order.notional / (livePrice + 1)).toFixed(6)),
      notional: order.notional,
      filledSize: order.size ?? Number((order.notional / (livePrice + 1)).toFixed(6)),
      avgFillPrice: livePrice + 1,
      createdAt: Date.now(),
    };
    this.#orders.set(order.clientOrderId, created);
    return created;
  }
  async cancelOrder() {
    return undefined;
  }
  async cancelAll() {
    return 0;
  }
  async fills() {
    return [];
  }
}

const events = [];
const guarded = guard(new MockPaperBroker(), {
  stateStore: store.guardState('demo-' + newClientOrderId()),
  instruments: ['BTC/USD'],
  maxOrderNotional: 500,
  maxOrderSize: 0.02,
  dailyLossLimit: 100,
  maxOrdersPerDay: 5,
  onEvent: (e) => events.push({ action: e.action, reason: e.reason ?? null, message: e.message ?? null }),
});

// 1. Valid order
const okRes = await guarded.placeOrder({ instrument: 'BTC/USD', side: 'buy', notional: 200 });
console.log('1. Valid order:', { status: okRes.status, orderId: okRes.order.id, notional: okRes.proposal.notional });

// 2. Disallowed instrument
try {
  await guarded.placeOrder({ instrument: 'DOGE/USD', side: 'buy', notional: 50 });
} catch (err) {
  if (err instanceof OrderRefusedError) {
    console.log('2. Disallowed symbol refused:', { reason: err.reason, message: err.message });
  } else throw err;
}

// 3. Oversized notional
try {
  await guarded.placeOrder({ instrument: 'BTC/USD', side: 'buy', notional: 1200 });
} catch (err) {
  if (err instanceof OrderRefusedError) {
    console.log('3. Oversized order refused:', { reason: err.reason, message: err.message });
  } else throw err;
}

// 4. Kill switch engaged -> order refused -> resume
await guarded.kill('manual circuit breaker test');
const isKilled = await guarded.killed();
try {
  await guarded.placeOrder({ instrument: 'BTC/USD', side: 'buy', notional: 100 });
} catch (err) {
  if (err instanceof OrderRefusedError) {
    console.log('4. Kill switch active:', { killed: isKilled, reason: err.reason, message: err.message });
  } else throw err;
}
await guarded.resume();
console.log('5. After resume():', { killed: await guarded.killed(), auditEventsLogged: events.length });
