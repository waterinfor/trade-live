import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { TradeDatabase } from '../demos/database.mjs';
import { tickLive } from './signal.mjs';
import { GateioFuturesProvider } from '../TickWire/dist/index.js';
import { BtcDualGate } from '../btc-live/btc-dual.mjs';
import { ZecDualGate } from '../zec-live/zec-dual.mjs';
import * as btc from '../btc-live/ledger.mjs';
import * as zec from '../zec-live/ledger.mjs';
import { startBook, observe } from '../live-review/observe.mjs';
import { runLoop, guard } from './schedule.mjs';

process.umask(0o077);
const root = join(homedir(),'gate-io');
const check = process.argv[2] === '--check';
if (!check && (process.argv[2] !== '--resident' || !process.env.WATCHDOG_USEC))
  throw Error('Use --check or the supervised resident unit');
await import('../execution/gate-network.mjs');
const source = join(root,'moni-trade/data/signals.sqlite');
if (!existsSync(source)) throw Error('Missing production signal database');
const store = check ? {db:new DatabaseSync(source,{readOnly:true})} : new TradeDatabase(source);
const version = () => {
  const s=statSync(join(root,'api-key.yaml'));
  return [s.ino,s.mtimeMs,s.mode,s.uid].join(':');
};
const loaded = version();
const keys = JSON.parse(execFileSync('python3',[join(root,'live-review/gate_credentials.py')],
  {encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore']}));
const provider = new GateioFuturesProvider();

function worker(coin, id, step, Gate, ledger) {
  const symbol = coin.toUpperCase()+'/USDT:USDT';
  const dir = join(root,coin+'-live');
  const path = join(dir,'execution.sqlite');
  if (!existsSync(path)) throw Error('Missing execution ledger');
  const db = check ? new DatabaseSync(path,{readOnly:true}) : ledger.openLedger(path);
  const strategy = id+'-dual';
  const mode = 'live-'+coin+'-dual';
  const venue = new Gate('live',keys);
  const stmt = store.db.prepare('SELECT bar_time,observed_at,position_'+coin+' AS quantity FROM '+id+'_decisions ORDER BY bar_time DESC LIMIT 1');
  const enabled = () => existsSync(join(root,'LIVE_ENABLED')) && existsSync(join(dir,'LIVE_ENABLED'));
  const log = row => {
    const msg=JSON.stringify({mode:check?'check':'live',symbol,at:Date.now(),...row})+'\n';
    if (check) process.stdout.write(msg);
    else appendFileSync(join(dir,'worker.log'),msg,{mode:0o600});
  };
  let feed, reload = 0, failures = 0;
  async function cycle(stop) {
    const started = Date.now();
    let phase='init';
    try {
      if (!check && !enabled()) { log({status:'disabled'}); return; }
      if (!feed?.snapshot()) { feed?.close(); feed=startBook(symbol); }
      const refresh = started >= reload;
      const generate = async () => { if (!check) await tickLive(id,store,provider); };
      // Wait for all reads to settle, including on failure, before reusing the client.
      const results = await Promise.allSettled([generate(),venue.accountId(),
        refresh ? venue.loadMarkets(true) : undefined]);
      for (const [i,r] of results.entries()) if (r.status==='rejected') {
        phase=['signal','account','markets'][i]; throw r.reason;
      }
      if (refresh) reload=started+300000;
      const account=results[1].value;
      phase='binding';
      const binding=db.prepare('SELECT mode,account_id FROM gate_account WHERE id=1').get();
      if (binding?.mode!==mode || binding.account_id!==account) throw Error('Unverified ledger');
      const row=stmt.get();
      phase='freshness';
      venue.checkFresh=()=>guard(row,step,!stop.aborted && enabled() && loaded===version());
      venue.verifyOrderSize(symbol,5);
      const target=Math.sign(row.quantity)*5;
      const info={bar:row.bar_time,target,orderContracts:5,observed:row.observed_at};
      if (check) {
        phase='check';
        const position=await venue.fetchPosition(symbol);
        await venue.verifyNoOpenOrders(symbol);
        const actual=position.side==='short' ? -position.contracts : position.contracts;
        if (actual!==target || actual!==ledger.localPosition(db,symbol) ||
            db.prepare("SELECT 1 FROM intents WHERE status!='done'").get()) throw Error('Unaligned account');
        log({...info,status:'aligned',actual});
        return;
      }
      // Only instrument this cycle's forwarding methods. Do not stack hooks on the persistent client.
      const api = {};
      for (const method of ['fetchOrder','fetchOrderFills','fetchPosition','verifyNoOpenOrders',
        'verifyOrderSize','market','createOrder']) api[method]=venue[method].bind(venue);
      observe(api,symbol,row.bar_time,target,feed);
      phase='execute';
      const status=await ledger.executeTarget(db,api,{strategy,symbol,bar:row.bar_time,target});
      log({...info,status,elapsedMs:Date.now()-started,book:!!feed.snapshot()});
      failures=0;
    } catch(e) {
      log({status:'error',phase,error:e.name});
      console.error(coin,phase,e.name);
      if(check) process.exitCode=1;
      if(++failures>=3) process.exitCode=1;
    }
  }
  return {cycle,id,signal:()=>stmt.get(),async close(){feed?.close();db.close();await venue.close();}};
}

const workers=[worker('btc','btc15',900000,BtcDualGate,btc),worker('zec','zec1h',3600000,ZecDualGate,zec)];
async function cycle(stop) {
  if (!check && loaded!==version()) throw Error('Reload credentials');
  await Promise.all(workers.map(w=>w.cycle(stop)));
  if (!check) {
    const log=join(root,'moni-trade/data/latest.log');
    const lines=workers.map(w=>JSON.stringify({strategy:w.id,mode:'live-signal',...w.signal()}));
    writeFileSync(log+'.next',lines.join('\n')+'\n');
    renameSync(log+'.next',log);
  }
  if (!check && process.exitCode) throw Error('Repeated cycle failure');
}
try {
  if(check) await cycle(new AbortController().signal);
  else {
    // Give the exchange time to publish the closed bar even on a service restart.
    if(Date.now()%60000<1200) await sleep(1200-Date.now()%60000);
    await runLoop(1200,cycle,true);
  }
} finally {
  await Promise.all(workers.map(w=>w.close()));
  store.db.close();
}
