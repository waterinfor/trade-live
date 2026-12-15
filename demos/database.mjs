import { SQLiteStore } from '../TickWire/dist/series/sqlite.js';

export class TradeDatabase extends SQLiteStore {
  constructor(path) {
    super(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reports(
        generated_at TEXT PRIMARY KEY,version INTEGER NOT NULL,metadata TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS reports_latest ON reports(version,generated_at DESC);
      CREATE TABLE IF NOT EXISTS report_results(
        report TEXT NOT NULL REFERENCES reports(generated_at),symbol TEXT NOT NULL,timeframe TEXT NOT NULL,
        ordinal INTEGER NOT NULL,result TEXT NOT NULL,PRIMARY KEY(report,symbol,timeframe));
      CREATE INDEX IF NOT EXISTS results_by_series ON report_results(symbol,timeframe,report);
      CREATE TABLE IF NOT EXISTS guard_days(scope TEXT,broker TEXT,day TEXT,start_equity REAL NOT NULL,
        orders INTEGER NOT NULL,PRIMARY KEY(scope,broker,day));
      CREATE TABLE IF NOT EXISTS guard_switches(scope TEXT PRIMARY KEY,reason TEXT NOT NULL,time INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS guard_events(id INTEGER PRIMARY KEY,scope TEXT NOT NULL,broker TEXT NOT NULL,
        time INTEGER NOT NULL,action TEXT NOT NULL,event TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_sessions(id INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS backtest_runs(id INTEGER PRIMARY KEY,created_at TEXT NOT NULL,
        provider TEXT NOT NULL,symbol TEXT NOT NULL,timeframe TEXT NOT NULL,strategy TEXT NOT NULL,
        parameters TEXT NOT NULL,metrics TEXT NOT NULL,equity TEXT NOT NULL,trades TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_orders(session INTEGER NOT NULL REFERENCES paper_sessions(id),
        client_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session,client_id));
      CREATE TABLE IF NOT EXISTS imports(source TEXT PRIMARY KEY);
      CREATE VIEW IF NOT EXISTS best_parameters AS
        SELECT report,symbol,timeframe,'builtin' AS strategy,
          json_extract(result,'$.builtin.bestParams') AS parameters,
          json_extract(result,'$.builtin.bestMetrics.strategyPct') AS return_pct FROM report_results
        UNION ALL SELECT report,symbol,timeframe,'custom6020',
          json_extract(result,'$.custom6020.bestParams'),
          json_extract(result,'$.custom6020.bestMetrics.strategyPct') FROM report_results;`);
    for (const base of ['zec', 'eth', 'sol', 'xrp']) {
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${base}1h_decisions(
        bar_time INTEGER PRIMARY KEY,observed_at INTEGER NOT NULL,close REAL NOT NULL,
        signal INTEGER NOT NULL,position_${base} REAL NOT NULL,cash_usdt REAL NOT NULL,
        equity_usdt REAL NOT NULL,missed_bars INTEGER NOT NULL,btc_reference_usdt REAL);
      CREATE TABLE IF NOT EXISTS ${base}1h_fills(
        bar_time INTEGER NOT NULL REFERENCES ${base}1h_decisions(bar_time),leg INTEGER NOT NULL,
        time INTEGER NOT NULL,quantity_${base} REAL NOT NULL,price REAL NOT NULL,fee_usdt REAL NOT NULL,
        PRIMARY KEY(bar_time,leg));`);
    }
    for (const strategy of ['btc15', 'btc6h']) {
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${strategy}_decisions(
        bar_time INTEGER PRIMARY KEY,observed_at INTEGER NOT NULL,close REAL NOT NULL,
        position_btc REAL NOT NULL,cash_usdt REAL NOT NULL,equity_usdt REAL NOT NULL,missed_bars INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ${strategy}_fills(
        bar_time INTEGER NOT NULL REFERENCES ${strategy}_decisions(bar_time),leg INTEGER NOT NULL,
        time INTEGER NOT NULL,quantity_btc REAL NOT NULL,price REAL NOT NULL,fee_usdt REAL NOT NULL,
        PRIMARY KEY(bar_time,leg));`);
    }
  }

  saveReport(report) { this.transaction(() => this.insertReport(report)); }

  saveBacktest(provider,symbol,timeframe,strategy,parameters,result) {
    this.db.prepare(`INSERT INTO backtest_runs(created_at,provider,symbol,timeframe,strategy,parameters,metrics,equity,trades)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(new Date().toISOString(),provider,symbol,timeframe,strategy,
      JSON.stringify(parameters),JSON.stringify(result.metrics),JSON.stringify(result.equity),JSON.stringify(result.trades));
  }

  insertReport(report) {
    const { matrix, ...metadata } = report;
    if (!report.generatedAt || !Array.isArray(matrix)) throw Error('Invalid optimization report');
    const saved = this.db.prepare('INSERT OR IGNORE INTO reports VALUES(?,?,?)')
      .run(report.generatedAt,report.version ?? 1,JSON.stringify(metadata));
    if (!saved.changes) return;
    const add = this.db.prepare('INSERT INTO report_results VALUES(?,?,?,?,?)');
    matrix.forEach((r,i) => add.run(report.generatedAt,r.symbol,r.timeframe,i,JSON.stringify(r)));
  }

  getReport(generatedAt) {
    const row = generatedAt
      ? this.db.prepare('SELECT * FROM reports WHERE generated_at=?').get(generatedAt)
      : this.db.prepare('SELECT * FROM reports WHERE version=2 ORDER BY generated_at DESC LIMIT 1').get();
    if (!row) return null;
    const matrix = this.db.prepare('SELECT result FROM report_results WHERE report=? ORDER BY ordinal')
      .all(row.generated_at).map(r => JSON.parse(r.result));
    return { ...JSON.parse(row.metadata), matrix };
  }

  guardState(scope) {
    const db = this.db;
    return {
      killed: () => !!db.prepare('SELECT 1 FROM guard_switches WHERE scope=?').get(scope),
      setKilled: (reason,time) => reason === undefined
        ? db.prepare('DELETE FROM guard_switches WHERE scope=?').run(scope)
        : db.prepare('INSERT OR REPLACE INTO guard_switches VALUES(?,?,?)').run(scope,reason,time),
      day: broker => db.prepare('SELECT day,start_equity AS startEquity,orders FROM guard_days WHERE scope=? AND broker=? ORDER BY day DESC LIMIT 1').get(scope,broker),
      setDay: (broker,s) => db.prepare('INSERT OR REPLACE INTO guard_days VALUES(?,?,?,?,?)').run(scope,broker,s.day,s.startEquity,s.orders),
      journal: e => db.prepare('INSERT INTO guard_events(scope,broker,time,action,event) VALUES(?,?,?,?,?)')
        .run(scope,e.broker,e.time,e.action,JSON.stringify(e)),
    };
  }
}
