import { TradeDatabase } from './database.mjs';
import { readExecution, runningStrategies } from './execution-view.mjs';
import { btcUnit, zecLots, paperFeeRate, paperSlippage } from './paper-settings.mjs';
import { contractPage, defaultMarketSources, externalCandles, marketContracts, marketOverview, marketSources, usdtSymbol } from './market-sources.mjs';
import { gateOverview, gateReadClient } from './gate-readonly.mjs';
import { openCredentials } from './credentials.mjs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import {
  CoinbaseProvider,
  GateioClient,
  GateioFuturesProvider,
  GateioProvider,
  KrakenProvider,
  OrderRefusedError,
  atr,
  backtest,
  bollinger,
  checkCandles,
  compareCandles,
  ema,
  guard,
  instrument,
  loadCandles,
  macd,
  newClientOrderId,
  rsi,
} from '../TickWire/dist/index.js';
import {
  FUTURES_COSTS,
  downsample,
  formatMetrics,
  optimizeAllFutures,
  precomputeSeries,
  runBuiltinBidirectional,
  runCustomMa6020,
} from './futures-optimizer.mjs';

const PORT = Number(process.env.PORT) || 16666;
const HOST = '127.0.0.1';
const htmlPath = fileURLToPath(new URL('./public/index.html', import.meta.url));
const browserAssets = new Map([
  ['/dashboard.mjs', ['./public/dashboard.mjs', 'text/javascript']],
  ['/trade-curve.mjs', ['./public/trade-curve.mjs', 'text/javascript']],
  ['/market-chart.mjs', ['./public/market-chart.mjs', 'text/javascript']],
  ['/vendor/klinecharts.js', ['./node_modules/klinecharts/dist/umd/klinecharts.min.js', 'text/javascript']],
  ['/vendor/klinecharts-LICENSE.txt', ['./node_modules/klinecharts/LICENSE', 'text/plain']],
  ['/vendor/klinecharts-NOTICE.txt', ['./node_modules/klinecharts/NOTICE', 'text/plain']],
]);
const keyPath = fileURLToPath(new URL('../gateio-key.txt', import.meta.url));

async function loadGateioCreds() {
  try {
    const raw = await readFile(keyPath, 'utf8');
    const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length >= 2) return { apiKey: lines[0], apiSecret: lines[1] };
  } catch {
    // key file optional
  }
  return {};
}

const creds = await loadGateioCreds();
const readonlyCreds = process.env.GATEIO_READONLY_API_KEY && process.env.GATEIO_READONLY_API_SECRET
  ? {apiKey: process.env.GATEIO_READONLY_API_KEY, apiSecret: process.env.GATEIO_READONLY_API_SECRET}
  : creds;
const store = new TradeDatabase();
const gateioClient = new GateioClient(creds);
const liveReadClient = gateReadClient(readonlyCreds);
const credentialOrigins = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`, `http://[::1]:${PORT}`]);
const passphraseVenues = new Set(['okx', 'bitget', 'kucoinfutures']);
let credentialsStore;
const exchangeCredentials = () => credentialsStore ??= openCredentials();

function isLocalCredentialRequest(req) {
  const origin = 'http://' + req.headers.host;
  return credentialOrigins.has(origin) &&
    (!req.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) &&
    (req.method === 'GET' ? !req.headers.origin || req.headers.origin === origin : req.headers.origin === origin);
}

function credentialStatus(exchange, saved) {
  const fallback = exchange === 'gate' && Boolean((readonlyCreds.apiKey ?? process.env.GATEIO_API_KEY) &&
    (readonlyCreds.apiSecret ?? process.env.GATEIO_API_SECRET));
  const key = saved?.apiKey;
  return {exchange, configured: Boolean(saved) || fallback, stored: Boolean(saved),
    maskedKey: key ? (key.length > 8 ? '••••' + key.slice(-4) : '••••') : null,
    updatedAt: saved?.updatedAt ?? null, supportsAccount: exchange === 'gate'};
}
const validBase = base => runningStrategies.some(row => row.base === base);
const gateioFutures = new GateioFuturesProvider();
const gateio = new GateioProvider();
const coinbase = new CoinbaseProvider();
const kraken = new KrakenProvider();

function getProvider(id) {
  if (id === 'gateio-futures') return gateioFutures;
  if (id === 'coinbase') return coinbase;
  if (id === 'kraken') return kraken;
  return gateio;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

let cachedAccount = null;
let cachedAccountAt = 0;
let pendingOptimization;

// ---------------------------------------------------------------------------
// Stateful Guarded Paper Broker for Interactive Risk Playground
// ---------------------------------------------------------------------------
function createGuardController(reset = false) {
  const session = store.transaction(() => {
    const existing = store.db.prepare('SELECT max(id) AS id FROM paper_sessions').get().id;
    return existing && !reset ? existing : store.db.prepare('INSERT INTO paper_sessions DEFAULT VALUES').run().lastInsertRowid;
  });
  const scope = 'web-paper-' + session;
  const approvedPrices = new WeakMap();
  const equity = 10_000;

  const mockBroker = {
    id: 'tickwire-paper-sim',
    environment: 'paper',
    host: 'localhost',
    normalize(request) {
      const inst = instrument(request.instrument);
      return {
        instrument: inst,
        side: request.side,
        type: request.type ?? 'market',
        ...(request.size !== undefined ? { size: request.size } : {}),
        ...(request.notional !== undefined ? { notional: request.notional } : {}),
        ...(request.limitPrice !== undefined ? { limitPrice: request.limitPrice } : {}),
        timeInForce: request.timeInForce ?? 'ioc',
        clientOrderId: request.clientOrderId ?? newClientOrderId(),
      };
    },
    async quote(instInput) {
      const instObj = instrument(instInput);
      try {
        const p = instObj.quote === 'USDT' ? gateioFutures : coinbase;
        const q = await p.getQuote(instObj);
        return { bid: q.bid, ask: q.ask };
      } catch {
        const fallback = instObj.base === 'ETH' ? 1455 : instObj.base === 'SOL' ? 61 : 46_600;
        return { bid: fallback - 1, ask: fallback + 1 };
      }
    },
    async getPositions() {
      return [];
    },
    async getAccount() {
      return { broker: 'tickwire-paper-sim', paper: true, currency: 'USD', equity, cash: equity, dayStartEquity: 10_000 };
    },
    async listOrders() {
      return []; // This paper broker fills every accepted order immediately.
    },
    async getOrder(ref) {
      const row = ref.clientOrderId && store.db.prepare('SELECT payload FROM paper_orders WHERE session=? AND client_id=?').get(session,ref.clientOrderId);
      return row ? JSON.parse(row.payload) : undefined;
    },
    async placeOrder(order) {
      const px = approvedPrices.get(order);
      if (px === undefined) throw new Error('Missing approved paper order price');
      approvedPrices.delete(order);
      const size = order.size ?? Number((order.notional / px).toFixed(6));
      const created = {
        broker: 'tickwire-paper-sim',
        id: `sim-${order.clientOrderId}`,
        clientOrderId: order.clientOrderId,
        instrument: order.instrument,
        side: order.side,
        type: order.type,
        status: 'filled',
        size,
        notional: order.notional ?? Number((size * px).toFixed(2)),
        filledSize: size,
        avgFillPrice: px,
        createdAt: Date.now(),
      };
      store.db.prepare('INSERT INTO paper_orders VALUES(?,?,?)').run(session,order.clientOrderId,JSON.stringify(created));
      return created;
    },
    async cancelOrder() {
      return undefined;
    },
    async cancelAll() {
      return 0;
    },
    async fills() {
      return [];
    },
  };

  const limits = {
    instruments: ['BTC/USDT', 'BTC/USD', 'ETH/USDT'],
    maxOrderNotional: 500,
    maxOrderSize: 0.5,
    dailyLossLimit: 100,
    maxOrdersPerDay: 5,
  };

  const guarded = guard(mockBroker, {
    ...limits,
    stateStore: store.guardState(scope),
    confirm(proposal) {
      approvedPrices.set(proposal.order, proposal.price);
      return true;
    },
  });

  return { guarded, limits, get events() {
    return store.db.prepare('SELECT event FROM guard_events WHERE scope=? ORDER BY id DESC LIMIT 50').all(scope)
      .map(row => JSON.parse(row.event)).map(ev => ({
        time: ev.time,
        action: ev.action,
        reason: ev.reason ?? null,
        message: ev.message ?? null,
        orderId: ev.orderId ?? null,
        instrument: ev.proposal?.order?.instrument?.symbol ?? null,
        notional: ev.proposal?.notional ?? null,
      }));
  } };
}

let guardCtrl = createGuardController();
let guardQueue = Promise.resolve();

// ---------------------------------------------------------------------------
// API Route Handlers
// ---------------------------------------------------------------------------
const compress = promisify(gzip);
let cachedReport;
async function sendFuturesReport(req, res, batch) {
  const row = batch
    ? store.db.prepare('SELECT generated_at FROM reports WHERE generated_at=?').get(batch)
    : store.db.prepare('SELECT generated_at FROM reports WHERE version=2 ORDER BY generated_at DESC LIMIT 1').get();
  if (batch && !row) return sendJson(res, 404, {error: 'Report not found'});
  const id = row?.generated_at ?? (await handleFuturesOptimize()).generatedAt;
  if (cachedReport?.id !== id) {
    const body = Buffer.from(JSON.stringify(store.getReport(id)));
    const tag = 'W/"' + createHash('sha256').update(body).digest('hex') + '"';
    cachedReport = {id, body, tag};
  }
  const report = cachedReport;
  const headers = {'etag': report.tag, 'cache-control': 'private, no-cache', 'vary': 'Accept-Encoding'};
  if (req.headers['if-none-match']?.split(',').some(tag => tag.trim() === report.tag || tag.trim() === '*')) {
    res.writeHead(304, headers);
    return res.end();
  }
  const useGzip = (req.headers['accept-encoding'] ?? '').split(',').some(token => {
    const match = /^\s*gzip\s*(?:;\s*q=([\d.]+))?\s*$/i.exec(token);
    return match && Number(match[1] ?? 1) > 0;
  });
  let body = report.body;
  if (useGzip) {
    report.gzip ??= compress(body).catch(err => { delete report.gzip; throw err; });
    body = await report.gzip;
    headers['content-encoding'] = 'gzip';
  }
  res.writeHead(200, {...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': body.length});
  res.end(body);
}

function handleFuturesOptimize() {
  pendingOptimization ??= optimizeAllFutures({ client: gateioClient, provider: gateioFutures, store })
    .finally(() => { pendingOptimization = undefined; });
  return pendingOptimization;
}

async function handleFuturesSimulate(body) {
  const symbol = body.symbol || 'BTC/USDT';
  const timeframe = body.timeframe || '1d';
  const strategyKind = body.strategyKind || 'builtin';
  const mode = body.mode || 'both';
  const initialCash = Number(body.initialCash) || FUTURES_COSTS.initialCash;

  const candles = await loadCandles({
    provider: gateioFutures,
    instrument: symbol,
    timeframe,
    from: '365d',
    store,
  });
  const pre = precomputeSeries(candles);
  const costs = {
    initialCash,
    feeRate: FUTURES_COSTS.feeRate,
    slippage: FUTURES_COSTS.slippage,
  };

  const custom = strategyKind === 'custom6020';
  const params = custom ? {
    maType: body.maType === 'EMA' ? 'EMA' : 'SMA',
    entryPeriod: Math.max(2, Number(body.entryPeriod) || 20),
    trendPeriod: Math.max(5, Number(body.trendPeriod) || 60),
    bufferPct: Math.max(0, Number(body.bufferPct) || 0),
    requireCross: body.requireCross !== false,
    mode,
  } : {
    fastPeriod: Math.max(2, Number(body.fastPeriod) || 12),
    slowPeriod: Math.max(4, Number(body.slowPeriod) || 50),
    rsiBuyMax: Number(body.rsiBuyMax) || 100,
    rsiSellMin: Number(body.rsiSellMin) || 101,
    mode,
  };
  const strategy = custom ? runCustomMa6020 : runBuiltinBidirectional;
  const res = strategy(candles, pre, params, costs);
  store.saveBacktest(gateioFutures.id, symbol, timeframe, strategyKind, { ...params, ...costs, since: '365d' }, res);
  const metrics = formatMetrics(candles, res);
  const spanDays =
    candles.length >= 2 ? Number(((candles.at(-1).time - candles[0].time) / 86_400_000).toFixed(1)) : 0;

  return {
    symbol,
    timeframe,
    strategyKind,
    mode,
    candlesCount: candles.length,
    spanDays,
    firstDate: candles[0] ? new Date(candles[0].time).toISOString().slice(0, 10) : null,
    lastDate: candles.at(-1) ? new Date(candles.at(-1).time).toISOString().slice(0, 10) : null,
    metrics,
    equity: downsample(res.equity, 120),
    trades: res.trades.slice(-40).reverse(),
  };
}

async function handleGateioAccount(url) {
  const saved = exchangeCredentials().get('gate');
  if (saved) {
    const data = await gateReadClient(saved).inspectAccount();
    return {...data, maskedKey: credentialStatus('gate', saved).maskedKey,
      permissions: data.permissions.map(p => ({...p, detail: p.granted ? '读取成功' : '读取失败或权限受限'}))};
  }
  const refresh = url.searchParams.get('refresh') === '1';
  if (!refresh && cachedAccount && Date.now() - cachedAccountAt < 30_000) {
    return cachedAccount;
  }
  const data = await gateioClient.inspectAccount();
  cachedAccount = data;
  cachedAccountAt = Date.now();
  return data;
}

import { strategyCurve } from './strategy-curve.mjs';
import { evaluateBias } from './bias-backtest.mjs';
import { readZecReport } from './zec-report.mjs';

async function handleMarket(url) {
  if (url.searchParams.get('view') === 'trades') {
    const base = url.searchParams.get('base');
    const from = Number(url.searchParams.get('from'));
    const to = Number(url.searchParams.get('to'));
    if (!base || !usdtSymbol.test(base + '/USDT') || !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) || from <= 0 || to <= from || to > Date.now() + 60000 ||
        to - from > (url.searchParams.get('scope')==='paper' ? 365 : 31) * 86400000) throw Error('无效的成交曲线区间');
    return strategyCurve(gateioFutures,store,base,from,to,url.searchParams.get('strategy'));
  }
  const providerId = url.searchParams.get('provider') || 'gateio-futures';
  const symbol = url.searchParams.get('symbol') || (providerId.startsWith('gateio') ? 'BTC/USDT' : 'BTC/USD');
  const timeframe = url.searchParams.get('timeframe') || '1h';
  const since = url.searchParams.get('since') || '14d';

  const isExternal = providerId !== 'gate' && Object.hasOwn(marketSources, providerId);
  const provider = isExternal ? {id: providerId} : getProvider(providerId);
  const t0 = performance.now();
  let fetchCount = 0;
  if (isExternal && (!usdtSymbol.test(symbol) ||
      !['15m', '30m', '1h', '1d'].includes(timeframe))) throw Error('请选择支持的 USDT 永续合约和周期');
  const [candles, quote] = isExternal
    ? [await externalCandles(providerId, symbol.split('/')[0], timeframe), null]
    : await Promise.all([
    loadCandles({
      provider,
      instrument: symbol,
      timeframe,
      from: since,
      store,
      onFetch: () => {
        fetchCount++;
      },
    }),
    provider.getQuote(symbol).catch(() => null),
  ]);
  if (isExternal) fetchCount = 1;
  const loadMs = Number((performance.now() - t0).toFixed(1));

  const closes = candles.map((c) => c.close);
  const ema20Arr = ema(closes, 20);
  const ema50Arr = ema(closes, 50);
  const rsi14Arr = rsi(closes, 14);
  const macdArr = macd(closes);
  const bbArr = bollinger(closes, { period: 20, stdDev: 2 });
  const atr14Arr = atr(candles, 14);
  const quality = checkCandles(candles, timeframe);

  const sliceStart = Math.max(0, candles.length - 160);
  const series = candles.slice(sliceStart).map((c, idx) => {
    const i = sliceStart + idx;
    return {
      ...c,
      ema20: ema20Arr[i] ?? null,
      ema50: ema50Arr[i] ?? null,
      rsi14: rsi14Arr[i] ?? null,
    };
  });

  const last = candles.at(-1) ?? null;

  return {
    provider: provider.id,
    symbol,
    timeframe,
    since: isExternal ? '最近 120 根' : since,
    loadMs,
    fetchCalls: fetchCount,
    totalCandles: candles.length,
    quote,
    quality: {
      count: quality.count,
      gaps: quality.gaps.length,
      duplicates: quality.duplicates.length,
      unordered: quality.unordered,
      misaligned: quality.misaligned.length,
    },
    latest: last
      ? {
          time: last.time,
          close: last.close,
          ema20: ema20Arr.at(-1) ?? null,
          ema50: ema50Arr.at(-1) ?? null,
          rsi14: rsi14Arr.at(-1) ?? null,
          atr14: atr14Arr.at(-1) ?? null,
          macd: macdArr.at(-1) ?? null,
          bollinger: bbArr.at(-1) ?? null,
        }
      : null,
    series,
  };
}

async function handleCompare(url) {
  const timeframe = url.searchParams.get('timeframe') || '1h';
  const since = url.searchParams.get('since') || '3d';
  return compareCandles(
    [
      { provider: gateioFutures, instrument: 'BTC/USDT' },
      { provider: gateio, instrument: 'BTC/USDT' },
      { provider: coinbase, instrument: 'BTC/USD' },
      { provider: kraken, instrument: 'BTC/USD' },
    ],
    'BTC/USD',
    timeframe,
    { from: since, store },
  );
}

async function handleBacktest(body) {
  const providerId = body.provider || 'gateio-futures';
  const symbol = body.symbol || (providerId.startsWith('gateio') ? 'BTC/USDT' : 'BTC/USD');
  const timeframe = body.timeframe || '1h';
  const since = body.since || '365d';
  const initialCash = Number(body.initialCash) || 10_000;
  const fastPeriod = Math.max(2, Number(body.fastPeriod) || 20);
  const slowPeriod = Math.max(fastPeriod + 1, Number(body.slowPeriod) || 50);
  const rsiBuyMax = Number(body.rsiBuyMax) || 65;
  const rsiSellMin = Number(body.rsiSellMin) || 75;

  const provider = getProvider(providerId);
  const candles = await loadCandles({
    provider,
    instrument: symbol,
    timeframe,
    from: since,
    store,
  });

  const lookbackNeed = Math.max(slowPeriod + 10, 60);
  const res = backtest({
    candles,
    initialCash,
    feeRate: 0.00075,
    slippage: 0.0003,
    strategy: (ctx) => {
      const win = ctx.lookback(lookbackNeed);
      if (win.length < slowPeriod + 5) return;
      const c = win.map((x) => x.close);
      const fast = ema(c, fastPeriod).at(-1);
      const slow = ema(c, slowPeriod).at(-1);
      const r = rsi(c, 14).at(-1);
      if (fast === undefined || slow === undefined || r === undefined) return;
      if (ctx.position === 0 && fast > slow && r < rsiBuyMax) ctx.buy();
      else if (ctx.position > 0 && (fast < slow || r > rsiSellMin)) ctx.sell();
    },
  });

  store.saveBacktest(provider.id,symbol,timeframe,'ema-rsi-long',
    { since, initialCash, fastPeriod, slowPeriod, rsiBuyMax, rsiSellMin, feeRate: 0.00075, slippage: 0.0003 },res);
  return {
    provider: provider.id,
    symbol,
    timeframe,
    since,
    candles: candles.length,
    metrics: res.metrics,
    trades: res.trades.slice(-30).reverse(),
    equity: downsample(res.equity, 140),
  };
}

async function handleGuard(body) {
  const action = body.action || 'status';
  if (action === 'reset') {
    guardCtrl = createGuardController(true);
    return { ok: true, action: 'reset', killed: false, limits: guardCtrl.limits, events: guardCtrl.events };
  }
  if (action === 'status') {
    return { ok: true, action: 'status', killed: await guardCtrl.guarded.killed(), limits: guardCtrl.limits, events: guardCtrl.events };
  }
  if (action === 'kill') {
    const res = await guardCtrl.guarded.kill(body.reason || 'UI manual kill switch');
    return { ok: true, action: 'kill', canceled: res.canceled, killed: await guardCtrl.guarded.killed(), limits: guardCtrl.limits, events: guardCtrl.events };
  }
  if (action === 'resume') {
    await guardCtrl.guarded.resume();
    return { ok: true, action: 'resume', killed: await guardCtrl.guarded.killed(), limits: guardCtrl.limits, events: guardCtrl.events };
  }
  if (action === 'order') {
    try {
      const result = await guardCtrl.guarded.placeOrder({
        instrument: body.instrument || 'BTC/USDT',
        side: body.side || 'buy',
        notional: Number(body.notional) || 100,
      });
      return { ok: true, action: 'order', result, killed: await guardCtrl.guarded.killed(), limits: guardCtrl.limits, events: guardCtrl.events };
    } catch (err) {
      if (err instanceof OrderRefusedError) {
        return { ok: false, action: 'order', reason: err.reason, message: err.message, killed: await guardCtrl.guarded.killed(), limits: guardCtrl.limits, events: guardCtrl.events };
      }
      throw err;
    }
  }
  throw new Error(`Unknown guard action: ${action}`);
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------
const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = await readFile(htmlPath, 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, version: '0.8.0', providers: ['gateio-futures', 'gateio', 'coinbase', 'kraken'] });
    }
    if (url.pathname === '/api/trading/credentials' && ['GET', 'POST'].includes(req.method)) {
      if (!isLocalCredentialRequest(req)) return sendJson(res, 403, {error: '请在本机控制台配置交易所密钥'});
      const exchange = url.searchParams.get('exchange') ?? 'gate';
      if (!Object.hasOwn(marketSources, exchange)) return sendJson(res, 400, {error: '不支持的交易所'});
      try {
        const vault = exchangeCredentials();
        if (req.method === 'POST') {
          if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
            return sendJson(res, 415, {error: '配置请求必须使用 JSON'});
          }
          const body = await readJsonBody(req);
          const fields = passphraseVenues.has(exchange) ? ['apiKey', 'apiSecret', 'passphrase'] : ['apiKey', 'apiSecret'];
          if (!fields.every(field => typeof body?.[field] === 'string' &&
              (field === 'passphrase' ? /^[ -~]{1,1024}$/.test(body[field]) && body[field].trim() : /^[!-~]{1,1024}$/.test(body[field])))) {
            return sendJson(res, 400, {error: '请填写完整有效的 API 凭证'});
          }
          vault.save(exchange, Object.fromEntries(fields.map(field => [field, body[field]])));
        }
        return sendJson(res, 200, credentialStatus(exchange, vault.get(exchange)));
      } catch {
        return sendJson(res, 500, {error: '无法访问密钥数据库，请检查 WSL 服务文件权限和加密密钥'});
      }
    }
    if (req.method === 'GET' && browserAssets.has(url.pathname)) {
      const [file, type] = browserAssets.get(url.pathname);
      const body = await readFile(new URL(file, import.meta.url));
      res.writeHead(200, {'content-type': type + '; charset=utf-8'});
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/execution/zec-forward') {
      return sendJson(res,200,await readZecReport());
    }
    if (req.method === 'GET' && url.pathname === '/api/execution/paper180') {
      let body;
      try {
        body = await readFile(new URL('./paper180.json.gz', import.meta.url));
      } catch (error) {
        if (error.code === 'ENOENT') return sendJson(res,404,{error:'尚未生成本地 180 天回测数据'});
        throw error;
      }
      res.writeHead(200, {'content-type':'application/json', 'content-encoding':'gzip', 'cache-control':'no-cache'});
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/execution/summary') {
      return sendJson(res, 200, readExecution(store.db));
    }
    if (req.method === 'GET' && url.pathname === '/api/bias-backtest') {
      const base = url.searchParams.get('base');
      if (!['BTC','ZEC'].includes(base)) return sendJson(res,400,{error:'请选择 BTC 或 ZEC'});
      return sendJson(res,200,evaluateBias(store.db,base,url.searchParams));
    }
    if (req.method === 'GET' && url.pathname === '/api/strategies') {
      return sendJson(res, 200, {
        instances: runningStrategies,
        reports: store.db.prepare('SELECT generated_at,version FROM reports ORDER BY generated_at DESC LIMIT 30').all(),
        backtests: store.db.prepare(`SELECT id,created_at,provider,symbol,timeframe,strategy,parameters,metrics
          FROM backtest_runs ORDER BY id DESC LIMIT 30`).all().map(row => ({
          ...row, parameters: JSON.parse(row.parameters), metrics: JSON.parse(row.metrics),
        })),
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/market/contracts') {
      const source = url.searchParams.get('source') ?? 'gate';
      if (!Object.hasOwn(marketSources, source)) return sendJson(res, 400, {error: '不支持的交易所'});
      const params = url.searchParams;
      const paginated = ['page', 'limit', 'search'].some(key => params.has(key));
      const page = Number(params.get('page') ?? 1), limit = Number(params.get('limit') ?? 20);
      const search = params.get('search') ?? '';
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100 || search.length > 128) {
        return sendJson(res, 400, {error: '行情分页或搜索参数无效'});
      }
      const board = await marketContracts(source, liveReadClient);
      return sendJson(res, 200, paginated ? contractPage(board, page, limit, search) : board);
    }
    if (req.method === 'GET' && ['/api/market/sources', '/api/gateio/readonly'].includes(url.pathname)) {
      const base = url.searchParams.get('base') ?? 'BTC';
      if (!(url.pathname === '/api/gateio/readonly' ? usdtSymbol.test(base + '/USDT') : validBase(base)))
        return sendJson(res, 400, {error: '不支持的永续合约'});
      if (url.pathname === '/api/gateio/readonly') {
        if (!isLocalCredentialRequest(req)) return sendJson(res, 403, {error: '请从本机控制台查询实盘账户'});
        let saved;
        try { saved = exchangeCredentials().get('gate'); }
        catch { return sendJson(res, 500, {error: '无法读取 Gate.io 密钥配置'}); }
        return sendJson(res, 200, await gateOverview(saved ? gateReadClient(saved) : liveReadClient,
          saved?.apiKey ?? readonlyCreds.apiKey ?? process.env.GATEIO_API_KEY, base, url.searchParams));
      }
      const ids = [...new Set((url.searchParams.get('sources') ?? defaultMarketSources.join(',')).split(','))]
        .filter(id => Object.hasOwn(marketSources, id));
      return sendJson(res, 200, await marketOverview(base, ids, liveReadClient));
    }
    if (req.method === 'GET' && ['/api/paper/btc-15m','/api/paper/btc-6h'].includes(url.pathname)) {
      const sixHour = url.pathname.endsWith('6h');
      const id = sixHour ? 'btc6h' : 'btc15';
      return sendJson(res, 200, {
        mode: 'paper', symbol: 'BTC/USDT', timeframe: sixHour ? '6h' : '15m', unitBtc: btcUnit,
        feeRate: paperFeeRate, slippage: paperSlippage,
        strategy: 'EMA 80/100, cross, 0.35% buffer',
        latest: store.db.prepare(`SELECT * FROM ${id}_decisions ORDER BY bar_time DESC LIMIT 1`).get() ?? null,
        fills: store.db.prepare(`SELECT * FROM ${id}_fills ORDER BY bar_time DESC,leg DESC LIMIT 50`).all(),
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/paper/zec-1h') {
      return sendJson(res, 200, {
        mode: 'paper', symbol: 'ZEC/USDT', timeframe: '1h', targetNotionalBtc: null,
        targetContracts: zecLots, feeRate: paperFeeRate, slippage: paperSlippage,
        strategy: 'EMA 25/30, cross, 0.35% buffer',
        latest: store.db.prepare('SELECT * FROM zec1h_decisions ORDER BY bar_time DESC LIMIT 1').get() ?? null,
        fills: store.db.prepare('SELECT * FROM zec1h_fills ORDER BY bar_time DESC,leg DESC LIMIT 50').all(),
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/futures/report') {
      return await sendFuturesReport(req, res, url.searchParams.get('generatedAt'));
    }
    if (req.method === 'POST' && url.pathname === '/api/futures/optimize') {
      return sendJson(res, 200, await handleFuturesOptimize());
    }
    if (req.method === 'POST' && url.pathname === '/api/futures/simulate') {
      return sendJson(res, 200, await handleFuturesSimulate(await readJsonBody(req)));
    }
    if (req.method === 'GET' && url.pathname === '/api/gateio/account') {
      if (!isLocalCredentialRequest(req)) return sendJson(res, 403, {error: '请从本机控制台查询账户'});
      return sendJson(res, 200, await handleGateioAccount(url));
    }
    if (req.method === 'GET' && url.pathname === '/api/market') {
      return sendJson(res, 200, await handleMarket(url));
    }
    if (req.method === 'GET' && url.pathname === '/api/compare') {
      return sendJson(res, 200, await handleCompare(url));
    }
    if (req.method === 'POST' && url.pathname === '/api/backtest') {
      return sendJson(res, 200, await handleBacktest(await readJsonBody(req)));
    }
    if (req.method === 'POST' && url.pathname === '/api/guard-test') {
      const body = await readJsonBody(req);
      const operation = guardQueue.then(() => handleGuard(body));
      guardQueue = operation.catch(() => {});
      return sendJson(res, 200, await operation);
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`TickWire Web Service listening on http://localhost:${PORT}`);
});
