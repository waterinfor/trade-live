import '../execution/gate-network.mjs';
import { TradeDatabase } from '../demos/database.mjs';
import { GateioFuturesProvider } from '../TickWire/dist/index.js';
import { tickLive } from './signal.mjs';
import { writeFileSync } from 'node:fs';
const store=new TradeDatabase('moni-trade/data/signals.sqlite');
const provider=new GateioFuturesProvider();
try {
  const results=await Promise.allSettled(['btc15','zec1h'].map(id=>tickLive(id,store,provider)));
  if(results.some(r=>r.status==='rejected')) throw Error('Signal update failed');
  writeFileSync('moni-trade/data/latest.log',new Date().toISOString()+' live signals ready\n');
} finally {store.db.close();}
