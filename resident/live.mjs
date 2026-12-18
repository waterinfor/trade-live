import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, statSync, writeFileSync, renameSync, openSync, closeSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SQLiteStore } from '../TickWire/dist/series/sqlite.js';
import { tickLive } from './signal.mjs';
import { plan, exitTarget, activate, step8 } from './btc-handoff.mjs';
import { effectiveTarget } from './size.mjs';
import { GateioFuturesProvider } from '../TickWire/dist/index.js';
import { startBook, observe } from '../live-review/observe.mjs';
import { runLoop, guard } from './schedule.mjs';

process.umask(0o077);
const root = join(homedir(),'gate-io');
const check = process.argv[2] === '--check';
const coinArg=process.argv[3];
const coins=['btc','zec'];
if (process.argv.length>4 || (coinArg!==undefined && !coins.includes(coinArg)) ||
    (!check && (process.argv[2]!=='--resident' || !process.env.WATCHDOG_USEC || !coinArg)))
  throw Error('Use --check [btc|zec] or a supervised --resident btc|zec');
await import('../execution/gate-network.mjs');
const version = () => {
  const s=statSync(join(root,'api-key.yaml'));
  return [s.ino,s.mtimeMs,s.mode,s.uid].join(':');
};
const loaded = version();
const keys = JSON.parse(execFileSync('python3',[join(root,'live-review/gate_credentials.py')],
  {encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore']}));
// The signal reader owns the bounded retry schedule for public candles only.
const provider = new GateioFuturesProvider({retries:0});

function worker(coin, id, step, Gate, ledger, orderContracts) {
  const symbol = coin.toUpperCase()+'/USDT:USDT';
  const dir = join(root,coin+'-live');
  const source = join(dir,'signals.sqlite');
  const path = join(dir,'execution.sqlite');
  if (!existsSync(source)) throw Error('Missing '+coin+' signal database');
  if (!existsSync(path)) throw Error('Missing execution ledger');
  const store = check ? {db:new DatabaseSync(source,{readOnly:true})} : new SQLiteStore(source);
  const db = check ? new DatabaseSync(path,{readOnly:true}) : ledger.openLedger(path);
  const phaseBTC=()=>coin==='btc'?plan(store.db):null;
  if(phaseBTC()==='btc8h'){id='btc8h';step=step8;}
  const mode = 'live-'+coin+'-dual';
  const venue = new Gate('live',keys);
  venue.ledgerPosition = () => ledger.localPosition(db,symbol);
  const statement=()=>store.db.prepare('SELECT bar_time,observed_at,position_'+coin+' AS quantity FROM '+id+'_decisions ORDER BY bar_time DESC LIMIT 1');
  let stmt=statement();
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
      const generate = async () => { if (!check) await tickLive(id,store,provider,Date.now,{stop}); };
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
      venue.verifyOrderSize(symbol,orderContracts);
      const handoff=phaseBTC();
      if((handoff==='btc8h')!==(id==='btc8h'))throw Error('BTC strategy changed outside worker');
      const held=venue.ledgerPosition();
      const target=exitTarget(handoff,held,effectiveTarget(Math.sign(row.quantity),held,orderContracts));
      const strategy=id+'-dual';
      const info={strategy,handoff,bar:row.bar_time,target,orderContracts,observed:row.observed_at};
      if (check) {
        phase='check';
        venue.checkFresh();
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
      if(handoff==='closing' && status==='aligned' && Date.now()-started<30000){
        phase='handoff';
        await activate(store,provider,stop,async()=>{
          venue.checkFresh();
          const position=await venue.fetchPosition(symbol);
          await venue.verifyNoOpenOrders(symbol);
          venue.checkFresh();
          return position.contracts===0 && venue.ledgerPosition()===0 &&
            !db.prepare("SELECT 1 FROM intents WHERE status!='done'").get();
        });
        id='btc8h';step=step8;stmt=statement();
        log({status:'switched',strategy:'btc8h-dual',bar:stmt.get().bar_time,target:0});
      }
      failures=0;
    } catch(e) {
      log({status:'error',phase,error:e.name});
      console.error(coin,phase,e.name);
      if(check) process.exitCode=1;
      if(++failures>=3) process.exitCode=1;
    }
  }
  return {cycle,get id(){return id;},signal:()=>stmt.get(),async close(){feed?.close();db.close();store.db.close();await venue.close();}};
}

// Do not import or open the other service's client or execution ledger.
async function createWorker(coin) {
  if (coin==='btc') {
    const {BtcDualGate,orderContracts}=await import('../btc-live/btc-dual.mjs');
    return worker(coin,'btc15',900000,BtcDualGate,await import('../btc-live/ledger.mjs'),orderContracts);
  }
  if (coin==='zec') {
    const {ZecDualGate,orderContracts}=await import('../zec-live/zec-dual.mjs');
    return worker(coin,'zec1h',3600000,ZecDualGate,await import('../zec-live/ledger.mjs'),orderContracts);
  }
  throw Error('Unsupported worker');
}

function publish(w) {
  const dir=join(root,'moni-trade/data');
  const path=join(dir,'latest.'+coinArg+'.log');
  writeFileSync(path+'.next',JSON.stringify({strategy:w.id,mode:'live-signal',...w.signal()})+'\n');
  renameSync(path+'.next',path);
  // Only serialize the legacy summary, after trading. The two workers never
  // wait for each other's signal, network calls or execution.
  const fd=openSync(join(dir,'latest.lock'),'a');
  try {
    execFileSync('/usr/bin/flock',['-w','1','3'],{stdio:['ignore','ignore','ignore',fd],timeout:2000});
    const files=coins.map(c=>join(dir,'latest.'+c+'.log')).filter(f=>existsSync(f));
    const log=join(dir,'latest.log');
    writeFileSync(log+'.next',files.map(f=>readFileSync(f,'utf8')).join(''));
    renameSync(log+'.next',log);
  } finally { closeSync(fd); }
}
const workers=await Promise.all((coinArg?[coinArg]:coins).map(createWorker));
async function cycle(stop) {
  if (!check && loaded!==version()) throw Error('Reload credentials');
  await Promise.all(workers.map(w=>w.cycle(stop)));
  if (!check) {
    try { publish(workers[0]); }
    catch(e) { console.error(coinArg,'signal summary unavailable',e.code ?? e.name); }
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
}
