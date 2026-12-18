import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {specs,signalSide} from './signal.mjs';

// Write only to a new staging directory. Verification opens both sides read-only.
const [input,out,...flags]=process.argv.slice(2);
const mode=flags[0]==='--verify';
if(mode) flags.shift();
if(!input || !out || (flags.length && (flags.length!==2 || flags[0]!=='--archive')))
  throw Error('Usage: split-signals.mjs snapshot.sqlite directory [--verify] [--archive pre-repair.sqlite]');
process.umask(0o077);
function open(path) {
  const db=new DatabaseSync(path,{readOnly:true});
  db.exec('PRAGMA trusted_schema=OFF; BEGIN');
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(r=>r.integrity_check),['ok']);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  return db;
}
const src=open(input);
const archive=flags.length ? open(flags[1]) : null;
try {
  if(!mode) mkdirSync(out);
  for(const id of ['btc15','zec1h']) {
    const [base,period,step,warm]=specs[id];
    const coin=base.toLowerCase();
    const dir=join(out,coin+'-live');
    const file=join(dir,'signals.sqlite');
    const scope=" WHERE provider='gateio-futures' AND symbol=? AND timeframe=?";
    const tables=['candles','coverage',id+'_decisions',id+'_fills'].map((name,i)=>{
      const sort=' ORDER BY '+['time','start','bar_time','bar_time,leg'][i];
      const sql=src.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name).sql;
      const query='SELECT * FROM '+name;
      const rows=i<2 ? src.prepare(query+scope+sort).all(base+'/USDT',period) : src.prepare(query+sort).all();
      return {sql,name,rows,select:query+sort};
    });
    if(!mode) {
      mkdirSync(dir);
      const db=new DatabaseSync(file);
      try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; BEGIN');
        for(const {sql,name,rows} of tables) {
          db.exec(sql);
          if(!rows.length) continue;
          const insert=db.prepare('INSERT INTO '+name+' VALUES('+Object.keys(rows[0]).map(()=>'?').join(',')+')');
          for(const row of rows) insert.run(...Object.values(row));
        }
        db.exec('COMMIT');
      } finally {db.close();}
    }
    const dst=open(file);
    try {
      const schema=dst.prepare("SELECT sql FROM sqlite_master WHERE type='table'").all();
      assert.deepEqual(schema.map(r=>r.sql).sort(),tables.map(t=>t.sql).sort());
      const [bars,ranges,decisions,fills]=tables.map(({rows,select,name})=>{
        const copy=dst.prepare(select).all();
        assert.deepEqual(copy,rows,id+' '+name+' differs from source');
        return copy;
      });
      assert.ok(decisions.length && bars.length===warm+decisions.length);
      assert.ok(ranges.length===1 && ranges[0].start===bars[0].time && ranges[0].end===bars.at(-1).time+step-1);
      for(const [i,r] of bars.entries()) {
        assert.ok(r.time%step===0 && r.time===bars[0].time+i*step && r.volume>0 &&
          r.high>=Math.max(r.open,r.close) && r.low<=Math.min(r.open,r.close) && r.low>0);
      }
      // Cache repair retained the original decisions. Reproduce the entire
      // archived prefix with its original inputs, never replace live candles.
      const prefix=archive?.prepare(tables[2].select).all() ?? [];
      const original=archive?.prepare('SELECT * FROM candles'+scope+' ORDER BY time').all(base+'/USDT',period) ?? [];
      if(archive) {
        assert.ok(prefix.length>0 && prefix.length<decisions.length);
        assert.deepEqual(prefix,decisions.slice(0,prefix.length),id+' archived decisions changed');
        assert.equal(original.length,warm+prefix.length);
        assert.ok(original.every((row,i)=>row.time===bars[i].time));
      }
      let held=0;
      for(const [i,d] of decisions.entries()) {
        const series=i<prefix.length ? original : bars;
        const bar=series[i+warm];
        assert.ok(d.bar_time===bar.time && d.close===bar.close && d.missed_bars===0);
        const side=signalSide(id,series.slice(i,i+warm+1),held);
        held=d['position_'+coin];
        assert.ok(side===Math.sign(held),id+' replay mismatch at '+bar.time);
      }
      console.log({id,bars:bars.length,replayed:decisions.length,archived:prefix.length,legacyFills:fills.length,last:bars.at(-1).time,held});
    } finally {dst.close();}
  }
} finally {src.close();archive?.close();}
