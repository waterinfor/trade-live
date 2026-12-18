import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {TradeDatabase} from '../demos/database.mjs';
import {SQLiteStore} from '../TickWire/dist/series/sqlite.js';
import {specs,tickLive} from './signal.mjs';

test('split only live series, replay archived inputs and reject edits or reuse',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'split-signals-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const src=join(dir,'shared.sqlite'),archive=join(dir,'old.sqlite'),out=join(dir,'split');
  for(const path of [src,archive]) {
    const db=new TradeDatabase(path);
    try {
      db.transaction(()=>{
        for(const [id,[coin,timeframe,step,warm]] of Object.entries(specs)){
          const key={symbol:coin+'/USDT',provider:'gateio-futures',timeframe};
          const n=path===src?2:1;
          const bars=Array.from({length:warm+n},(_,i)=>({
            time:i*step,open:100,high:101,low:99,close:100,volume:1,closed:true
          }));
          if(path===src) bars[warm].close=100.01;
          const range=[[0,bars.length*step-1]];
          db.writeSeries(key,bars,range);
          db.writeSeries({...key,provider:'paper'},bars,range);
          for(let i=0;i<n;i++) {
            const values=[(warm+i)*step,(warm+i+1)*step,100,0,10000,10000,0];
            if(id==='zec1h'){values.splice(3,0,0);values.push(null);}
            db.db.prepare('INSERT INTO '+id+'_decisions VALUES('+values.map(()=>'?').join(',')+')').run(...values);
          }
        }
      });
    } finally {db.db.close();}
  }
  const run=(...args)=>spawnSync(process.execPath,[
    fileURLToPath(new URL('split-signals.mjs',import.meta.url)),src,out,...args,'--archive',archive
  ],{encoding:'utf8'});
  const created=run();
  assert.equal(created.status,0,created.stderr);
  assert.notEqual(run().status,0);
  assert.equal(run('--verify').status,0);
  const btc=new DatabaseSync(join(out,'btc-live/signals.sqlite'));
  try {
    assert.equal(btc.prepare('SELECT COUNT(*) AS n FROM candles').get().n,802);
    assert.equal(btc.prepare("SELECT 1 FROM sqlite_master WHERE name='zec1h_decisions'").get(),undefined);
    btc.exec('UPDATE btc15_decisions SET cash_usdt=1');
  } finally {btc.close();}
  assert.match(run('--verify').stderr,/differs from source/);

  // Simulate a stalled writer while the other worker ingests its next bar.
  for(const [id,blocked] of [['zec1h','btc'],['btc15','zec']]) {
    const [coin,,step,warm]=specs[id];
    const stall=new DatabaseSync(join(out,blocked+'-live/signals.sqlite'));
    const store=new SQLiteStore(join(out,coin.toLowerCase()+'-live/signals.sqlite'));
    try {
      stall.exec('BEGIN IMMEDIATE');
      const provider={id:'gateio-futures',getCandles(symbol,tf,{from,limit}){
        const duration=tf==='1m'?60000:step;
        return Array.from({length:limit},(_,i)=>({
          time:from+i*duration,open:100,high:101,low:99,close:100,volume:duration/60000,closed:true
        }));
      }};
      await tickLive(id,store,provider,()=>(warm+3)*step+1200);
      assert.equal(store.db.prepare('SELECT max(bar_time) AS last FROM '+id+'_decisions').get().last,(warm+2)*step);
    } finally {stall.close();store.db.close();}
  }
});
