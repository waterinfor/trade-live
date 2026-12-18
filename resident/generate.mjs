import '../execution/gate-network.mjs';
import { SQLiteStore } from '../TickWire/dist/series/sqlite.js';
import { GateioFuturesProvider } from '../TickWire/dist/index.js';
import { tickLive } from './signal.mjs';
import { existsSync,writeFileSync } from 'node:fs';
const provider=new GateioFuturesProvider();
const results=await Promise.allSettled(['btc15','zec1h'].map(async id=>{
  const path=id.slice(0,3)+'-live/signals.sqlite';
  if (!existsSync(path)) throw Error('Missing '+id+' signal database');
  const store=new SQLiteStore(path);
  try { await tickLive(id,store,provider); }
  finally { store.db.close(); }
}));
if(results.some(r=>r.status==='rejected')) throw Error('Signal update failed');
writeFileSync('moni-trade/data/latest.log',new Date().toISOString()+' live signals ready\n');
