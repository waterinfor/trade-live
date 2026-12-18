// Run once from demos/ in the WSL paper installation, before enabling the new worker.
import { GateioFuturesProvider } from '../TickWire/dist/index.js';
import { TradeDatabase } from './database.mjs';
import { prepareSignal } from '../resident/paper8-signal.mjs';
import { readExecution } from './execution-view.mjs';

const store = new TradeDatabase();
try {
  const db = store.db;
  const check = () => {
    const row = readExecution(db).rows.find(r => r.id === 'btc15');
    if (!row?.aligned || ![-10,0,10].includes(row.target) ||
        row.decision.bar_time !== Math.floor(Date.now()/900000)*900000-900000)
      throw Error('BTC15 ledger not ready');
    return row;
  };
  const old = check();
  for (const table of ['btc15_decisions','btc15_fills']) {
    const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table).sql;
    db.exec(ddl.replaceAll('btc15','btc8h').replace('CREATE TABLE ','CREATE TABLE IF NOT EXISTS '));
  }
  if (db.prepare('SELECT 1 FROM btc8h_decisions').get()) throw Error('Already seeded');
  const {end,close,commit} = await prepareSignal('btc8h',store,new GateioFuturesProvider(),Date.now,{paper:true});
  commit(at => {
    const {decision:d} = check();
    if (d.bar_time !== old.decision.bar_time || d.quantity !== old.decision.quantity)
      throw Error('BTC15 changed during migration');
    // Carry the ledger without trading retrospectively at a historical close.
    db.prepare('INSERT INTO btc8h_decisions VALUES(?,?,?,?,?,?,0)')
      .run(end,at,close,d.quantity,d.cash_usdt,d.cash_usdt+d.quantity*close);
  });
  console.log(db.prepare('SELECT * FROM btc8h_decisions').get());
} finally { store.db.close(); }
