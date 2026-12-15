import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TradeDatabase } from './database.mjs';

const source = resolve(process.argv[2] || fileURLToPath(new URL('.', import.meta.url)));
const db = new TradeDatabase();
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const lines = path => readFileSync(path,'utf8').split(/\r?\n/).filter(s => s.trim()).map(s => JSON.parse(s));
const children = dir => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
const folders = dir => children(dir).filter(e => e.isDirectory()).map(e => e.name);

// The deployment cache is imported before optional secondary sources. A rerun never
// replaces newer candles or replays previously imported audit events.
try {
  db.transaction(() => {
    if (db.db.prepare('SELECT 1 FROM imports WHERE source=?').get(source)) return;
    for (const name of ['.cache','.cache-cli']) {
      const root = join(source,name);
      for (const provider of folders(root).filter(p => p !== 'reports')) {
        for (const symbol of folders(join(root,provider))) {
          const dir = join(root,provider,symbol);
          const periods = new Set(children(dir).filter(e => e.isFile() && /(?:\.jsonl|\.ranges\.json)$/.test(e.name))
            .map(e => e.name.replace(/(?:\.jsonl|\.ranges\.json)$/,'')));
          for (const period of periods) {
            const data = join(dir,period+'.jsonl'), ranges = join(dir,period+'.ranges.json');
            const rows = new Map();
            if (existsSync(data)) for (const candle of lines(data)) rows.set(candle.time,{ ...candle, closed:true });
            db.writeSeries({ provider:decodeURIComponent(provider), symbol:decodeURIComponent(symbol),
              timeframe:period.replace(/mo$/,'M') },rows.values(),existsSync(ranges) ? json(ranges) : [],true);
          }
        }
      }
      const latest = join(root,'futures-optimization-report.json');
      if (existsSync(latest)) db.insertReport(json(latest));
      const reports = join(root,'reports');
      for (const entry of children(reports)) if (entry.isFile() && entry.name.endsWith('.json')) {
        db.insertReport(json(join(reports,entry.name)));
      }
    }
    const dir = join(source,'.guard-state');
    if (existsSync(dir)) {
      const state = db.guardState('legacy-paper');
      if (existsSync(join(dir,'daily.json'))) for (const [broker,day] of Object.entries(json(join(dir,'daily.json')))) state.setDay(broker,day);
      if (existsSync(join(dir,'journal.jsonl'))) for (const e of lines(join(dir,'journal.jsonl'))) state.journal(e);
      if (existsSync(join(dir,'kill-switch'))) {
        const k = json(join(dir,'kill-switch'));
        state.setKilled(k.reason,Date.parse(k.at));
      }
    }
    db.db.prepare('INSERT INTO imports VALUES(?)').run(source);
  });
  for (const t of ['candles','coverage','reports','report_results','guard_days','guard_events']) {
    console.log(t,db.db.prepare('SELECT count(*) AS n FROM '+t).get().n);
  }
} finally {
  db.db.close();
}
