import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const marketSources = {gate: 'Gate.io', okx: 'OKX', bitget: 'Bitget', kucoinfutures: 'KuCoin Futures',
  binanceusdm: 'Binance USDⓈ-M', bybit: 'Bybit'};
export const defaultMarketSources = ['gate', 'okx', 'bitget', 'kucoinfutures'];
const require = createRequire(import.meta.url);
const executionRequire = createRequire(new URL('../../trade-live-execution/package.json', import.meta.url));
const clients = new Map();
function client(id) {
  if (!clients.has(id)) {
    let ccxt;
    try { ccxt = require('ccxt'); }
    catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
      ccxt = executionRequire('ccxt');
    }
    clients.set(id, new ccxt[id]({timeout: 6000, enableRateLimit: true, options: {defaultType: 'swap'}}));
  }
  return clients.get(id);
}

let metrics;
function database() {
  if (!metrics) {
    const path = fileURLToPath(new URL('../data/market-health.sqlite', import.meta.url));
    mkdirSync(dirname(path), {recursive: true});
    metrics = new DatabaseSync(path);
    metrics.exec(`CREATE TABLE IF NOT EXISTS samples(source TEXT, base TEXT, time INTEGER, ms INTEGER, success INTEGER);
      CREATE INDEX IF NOT EXISTS sample_time ON samples(time);`);
  }
  return metrics;
}
const active = new Map();
const cache = new Map();
async function sample(id, base, gate) {
  const start = Date.now();
  let result;
  try {
    const symbol = base + '/USDT:USDT';
    if (id === 'gate') {
      const [row] = await gate.publicGet('/api/v4/futures/usdt/tickers', {contract: base + '_USDT'}, AbortSignal.timeout(6500));
      if (!row) throw Error('No contract');
      result = {last: Number(row.last), bid: Number(row.highest_bid), ask: Number(row.lowest_ask),
        quoteVolume: Number(row.volume_24h_settle), funding: Number(row.funding_rate), exchangeTime: null};
    } else {
      const venue = client(id);
      const ticker = await venue.fetchTicker(symbol);
      const {last, quoteVolume, timestamp} = ticker;
      const book = ticker.bid && ticker.ask ? null : await venue.fetchOrderBook(symbol).catch(() => null);
      let funding = ticker.info?.fundingRate;
      if (funding == null) funding = (await venue.fetchFundingRate(symbol).catch(() => null))?.fundingRate;
      result = {last, bid: ticker.bid ?? book?.bids[0]?.[0], ask: ticker.ask ?? book?.asks[0]?.[0],
        quoteVolume, funding: funding == null ? null : Number(funding), exchangeTime: timestamp ?? null};
    }
    if (!(result.last > 0)) throw Error('Invalid quote');
  } catch (err) {
    const code = String(err.message).match(/\b(403|429|451|503)\b/)?.[0];
    result = {error: err.name === 'BadSymbol' ? '该平台暂无此合约' : `行情不可用${code ? ' · HTTP ' + code : ''}`};
  }
  const receivedAt = Date.now();
  const db = database();
  const cutoff = receivedAt - 86_400_000;
  db.prepare('DELETE FROM samples WHERE time < ?').run(cutoff);
  db.prepare('INSERT INTO samples VALUES(?,?,?,?,?)').run(id, base, receivedAt, receivedAt - start, Number(!result.error));
  const rows = db.prepare('SELECT ms, success FROM samples WHERE source=? AND base=? AND time>=? ORDER BY ms').all(id, base, cutoff);
  const times = rows.filter(row => row.success).map(row => row.ms);
  return {id, label: marketSources[id], ...result, receivedAt, sampleCount: rows.length, successRate: times.length / rows.length,
    p50: times[Math.ceil(times.length * 0.5) - 1], p95: times[Math.ceil(times.length * 0.95) - 1]};
}

export async function marketOverview(base, ids, gate) {
  return Promise.all(ids.map(async id => {
    const key = id + ':' + base;
    const saved = cache.get(key);
    if (saved && Date.now() - saved.receivedAt < 20_000) return saved;
    if (!active.has(key)) active.set(key, sample(id, base, gate).then(result => {
      cache.set(key, result);
      return result;
    }).finally(() => active.delete(key)));
    return active.get(key);
  }));
}

const boards = new Map();
const boardRequests = new Map();
export const usdtSymbol = /^[^\s/:]{1,40}\/USDT$/u;

async function fetchBoard(id, gate) {
  if (id === 'gate') {
    const rows = await gate.publicGet('/api/v4/futures/usdt/tickers', {}, AbortSignal.timeout(6500));
    return rows.filter(row => row.contract?.endsWith('_USDT')).map(row => ({
      symbol: row.contract.replace(/_USDT$/, '/USDT'), last: Number(row.last),
      bid: Number(row.highest_bid), ask: Number(row.lowest_ask),
      quoteVolume: Number(row.volume_24h_settle), funding: Number(row.funding_rate),
    }));
  }
  const venue = client(id);
  await venue.loadMarkets();
  const params = id === 'okx' ? {instType: 'SWAP'} : {};
  const tickers = await venue.fetchTickers(undefined, params);
  return Object.values(tickers).flatMap(ticker => {
    const market = venue.markets[ticker.symbol];
    if (!market?.swap || market.settle !== 'USDT' || market.quote !== 'USDT') return [];
    const funding = ticker.info?.fundingRate;
    return [{
      symbol: market.base + '/USDT', last: ticker.last, bid: ticker.bid, ask: ticker.ask,
      quoteVolume: ticker.quoteVolume, funding: funding == null ? null : Number(funding),
      exchangeTime: ticker.timestamp ?? null,
    }];
  });
}

export async function marketContracts(id, gate) {
  const saved = boards.get(id);
  if (saved && Date.now() - saved.checkedAt < 3000) return saved;
  if (!boardRequests.has(id)) boardRequests.set(id, (async () => {
    try {
      const rows = (await fetchBoard(id, gate)).filter(row => usdtSymbol.test(row.symbol) && row.last > 0);
      if (!rows.length) throw Error('No USDT perpetual quotes');
      rows.sort((a, b) => (b.quoteVolume ?? 0) - (a.quoteVolume ?? 0) || a.symbol.localeCompare(b.symbol));
      const receivedAt = Date.now();
      return {rows, receivedAt, checkedAt: receivedAt};
    } catch (err) {
      const code = String(err.message).match(/\b(403|429|451|503)\b/)?.[0];
      return {rows: saved?.rows ?? [], receivedAt: saved?.receivedAt ?? null, checkedAt: Date.now(),
        error: `行情不可用${code ? ' · HTTP ' + code : ''}`};
    }
  })().then(data => {
    boards.set(id, data);
    return data;
  }).finally(() => boardRequests.delete(id)));
  return boardRequests.get(id);
}

export function contractPage(board, page, limit, search) {
  const normalize = text => text.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
  const query = normalize(search);
  const matches = query ? board.rows.filter(row => normalize(row.symbol).includes(query)) : board.rows;
  const pages = Math.max(1, Math.ceil(matches.length / limit));
  const current = Math.min(page, pages);
  return {...board, total: board.rows.length, matched: matches.length, page: current, pages,
    rows: matches.slice((current - 1) * limit, current * limit)};
}

export async function externalCandles(id, base, timeframe) {
  const step = {'15m': 900_000, '30m': 1_800_000, '1h': 3_600_000, '1d': 86_400_000}[timeframe];
  const rows = await client(id).fetchOHLCV(base + '/USDT:USDT', timeframe, undefined, 120);
  return rows.filter(([time]) => time + step <= Date.now()).map(([time, open, high, low, close, volume]) => ({
    time, open, high, low, close, volume,
  }));
}
