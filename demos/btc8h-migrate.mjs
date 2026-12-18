// Cloud paper only. Run under the scheduler maintenance lock, or on SQLite backup copies.
import { DatabaseSync } from 'node:sqlite';
import { GateioFuturesProvider } from '../TickWire/dist/index.js';
import { prepareSignal } from '../resident/signal.mjs';
import { TradeDatabase } from './database.mjs';
import { btcUnit } from './paper-settings.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function migrate(store, ledger, venue, provider, clock=Date.now) {
  const db=store.db;
  function current() {
    const row=db.prepare('SELECT * FROM btc15_decisions ORDER BY bar_time DESC LIMIT 1').get();
    const lots=row.position_btc / 0.0001;
    const symbol='BTC/USDT:USDT';
    if (![0,btcUnit,-btcUnit].includes(row.position_btc) ||
        !Number.isFinite(row.cash_usdt) ||
        row.bar_time!==Math.floor(clock()/900000)*900000-900000 ||
        ledger.prepare("SELECT bar FROM checkpoints WHERE strategy='btc15'").get()?.bar!==row.bar_time ||
        ledger.prepare("SELECT 1 FROM checkpoints WHERE strategy='btc8h'").get() ||
        ledger.prepare("SELECT 1 FROM intents WHERE symbol=? AND status!='done'").get(symbol) ||
        ledger.prepare('SELECT coalesce(sum(signed_contracts),0) n FROM fills WHERE symbol=?').get(symbol).n!==lots ||
        venue.prepare("SELECT coalesce(sum(size),0) n FROM orders WHERE contract='BTC_USDT'").get().n!==lots)
      throw Error('BTC paper ledger not ready');
    return row;
  }
  const previous=current();
  store.transaction(()=>{
    for (const name of ['btc15_decisions','btc15_fills']) {
      const {sql}=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name);
      db.exec(sql.replaceAll('btc15','btc8h').replace('CREATE TABLE ','CREATE TABLE IF NOT EXISTS '));
    }
  });
  if (db.prepare('SELECT 1 FROM btc8h_decisions').get()) throw Error('Already migrated');
  const {end,close,commit}=await prepareSignal('btc8h',store,provider,clock,{paper:true});
  commit(at=>{
    const row=current();
    if (row.bar_time!==previous.bar_time || row.position_btc!==previous.position_btc)
      throw Error('BTC position changed');
    // Carry the existing position and cash. No simulated fills at the historical close.
    db.prepare('INSERT INTO btc8h_decisions VALUES(?,?,?,?,?,?,0)')
      .run(end,at,close,row.position_btc,row.cash_usdt,row.cash_usdt+row.position_btc*close);
  });
  const result=db.prepare('SELECT * FROM btc8h_decisions').get();
  if (result?.bar_time!==end || result.position_btc!==previous.position_btc || result.cash_usdt!==previous.cash_usdt)
    throw Error('Handoff verification failed');
  return result;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const store=new TradeDatabase(resolve('data/signals.sqlite'));
  const ledger=new DatabaseSync('data/execution.sqlite',{readOnly:true});
  const venue=new DatabaseSync('data/paper-gate.sqlite',{readOnly:true});
  try { console.log(await migrate(store,ledger,venue,new GateioFuturesProvider())); }
  finally { store.db.close(); ledger.close(); venue.close(); }
}
