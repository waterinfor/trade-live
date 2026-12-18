import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hourlyStrategies } from './zec1h-paper.mjs';
import { summarizePaperPnl } from './paper-pnl.mjs';

const state = process.env.TRADE_EXECUTION_STATE ??
  fileURLToPath(new URL('../execution/data/', import.meta.url));

export const runningStrategies = [
  {base: 'BTC', id: 'btc15', timeframe: '15m', parameters: 'EMA 80/100 · 0.35%', multiplier: 0.0001},
  {base: 'BTC', id: 'btc6h', timeframe: '6h', parameters: 'EMA 80/100 · 0.35%', multiplier: 0.0001},
  ...Object.entries(hourlyStrategies).map(([base, config]) => ({
    base, id: base.toLowerCase() + '1h', timeframe: '1h',
    parameters: `${config.average.name.toUpperCase()} ${config.entryPeriod}/${config.trendPeriod} · ${(config.buffer * 100).toFixed(2)}%`,
    multiplier: config.multiplier,
  })),
];

export function readExecution(source) {
  const groups = [readBook(source, state, runningStrategies.filter(s => s.id !== 'btc6h'))];
  const sixHour = join(state,'btc6h');
  if (existsSync(join(sixHour,'execution.sqlite')) && existsSync(join(sixHour,'paper-gate.sqlite'))) {
    groups.push(readBook(source, sixHour, runningStrategies.filter(s => s.id === 'btc6h')));
  }
  const rows = groups.flatMap(group => group.rows);
  const orders = groups.flatMap(group => group.orders).sort((a,b) => b.time-a.time);
  const fills = groups.flatMap(group => group.fills).sort((a,b) => b.bar-a.bar);
  const pnlTotals = Object.fromEntries(['realizedNet', 'unrealized', 'total'].map(field => [
    field, rows.every(({pnl}) => Number.isFinite(pnl[field])) ? rows.reduce((sum, row) => sum + row.pnl[field],0) : null,
  ]));
  return {mode:'paper', observedAt:Date.now(), rows, orders, fills, pnlTotals};
}

function readBook(source, directory, strategies) {
  const ledger = new DatabaseSync(join(directory, 'execution.sqlite'), {readOnly: true});
  try {
    const venue = new DatabaseSync(join(directory, 'paper-gate.sqlite'), {readOnly: true});
    try {
      ledger.exec('PRAGMA busy_timeout=3000; BEGIN');
      venue.exec('PRAGMA busy_timeout=3000; BEGIN');
      const orders = venue.prepare('SELECT id,contract,size,px,fee,time,reduce_only FROM orders WHERE time>=unixepoch()-366*86400 ORDER BY id DESC').all();
      const fills = ledger.prepare(`SELECT f.*, i.strategy, i.bar, i.leg, i.exchange_id
        FROM fills f JOIN intents i ON i.client_id=f.client_id
        WHERE i.bar>=(unixepoch()-367*86400)*1000 ORDER BY i.bar DESC, f.rowid DESC`).all();
      const rows = strategies.map(({base, id, timeframe, parameters, multiplier}) => {
        const decision = source.prepare(`SELECT bar_time, close, position_${base.toLowerCase()} AS quantity, cash_usdt, equity_usdt
          FROM ${id}_decisions ORDER BY bar_time DESC LIMIT 1`).get();
        const symbol = base + '/USDT:USDT';
        const local = ledger.prepare('SELECT count(*) AS fills, round(coalesce(sum(signed_contracts),0),8) AS contracts FROM fills WHERE symbol=?').get(symbol);
        const external = venue.prepare('SELECT count(*) AS orders, round(coalesce(sum(size),0),8) AS contracts FROM orders WHERE contract=?').get(base + '_USDT');
        const checkpoint = ledger.prepare('SELECT bar FROM checkpoints WHERE strategy=?').get(id)?.bar ?? null;
        const unsettled = ledger.prepare("SELECT client_id, status, bar FROM intents WHERE symbol=? AND status!='done'").all(symbol);
        const target = decision ? Number((decision.quantity / multiplier).toFixed(8)) : null;
        return {base, id, timeframe, parameters, multiplier, decision, target, local, external, checkpoint, unsettled,
          aligned: target !== null && decision.bar_time === checkpoint && target === local.contracts &&
            target === external.contracts && unsettled.length === 0};
      });
      const {realized, byContract} = summarizePaperPnl(
        venue.prepare('SELECT id,contract,size,px,fee,reduce_only FROM orders ORDER BY id').iterate(),
        new Map(rows.map(({base, multiplier, decision}) => [base + '_USDT', {multiplier, mark: decision?.close}])),
        new Set(orders.map(order => order.id)),
      );
      for (const order of orders) {
        order.realized = realized.get(order.id) ?? null;
        order.strategy = strategies.find(s => s.base + '_USDT' === order.contract)?.id;
      }
      for (const row of rows) row.pnl = byContract.get(row.base + '_USDT');
      for (const fill of fills) {
        if (runningStrategies.some(row => row.id === fill.strategy)) {
          fill.sourceSignal = Boolean(source.prepare(`SELECT 1 FROM ${fill.strategy}_fills WHERE bar_time=? LIMIT 1`).get(fill.bar));
        }
      }
      return {rows, orders, fills};
    } finally {
      venue.close();
    }
  } finally {
    ledger.close();
  }
}
