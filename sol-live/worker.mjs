import { execFileSync } from 'node:child_process';
import { existsSync,statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { GateioFuturesProvider } from '../TickWire/dist/index.js';
import { SQLiteStore } from '../TickWire/dist/series/sqlite.js';
import { guard,runLoop } from '../resident/schedule.mjs';
import { bindGateAccount,executeTarget,localPosition,openLedger } from '../zec-live/ledger.mjs';
import { SolDualGate,orderContracts,strategy,symbol } from './sol-dual.mjs';
import { latest,liveConfig,schema,step,tickSol,validateTarget } from './signal.mjs';

process.umask(0o077);
const mode = process.argv[2];
const init = mode === '--init';
const resident = mode === '--resident';
if ((!init && !resident && mode !== '--check') || (resident && !process.env.WATCHDOG_USEC))
  throw Error('Use --init, --check or supervised --resident');
const root = join(homedir(),'gate-io');
const dir = join(root,'sol-live');
const book = join(dir,'execution.sqlite'), prices = join(dir,'signals.sqlite');
const flag = join(dir,'LIVE_ENABLED');
const enabled = () => existsSync(join(root,'LIVE_ENABLED')) && existsSync(flag);
const version = () => {
  const s = statSync(join(root,'api-key.yaml'));
  return [s.ino,s.size,s.mtimeMs].join(':');
};
const log = fields => console.log(JSON.stringify({at:Date.now(),symbol,mode,...fields}));
const read = path => new DatabaseSync(path,{readOnly:true});
const binding = 'live-sol-dual';

function verifyAccount(db,coin,id) {
  const account = db.prepare('SELECT mode,account_id FROM gate_account WHERE id=1').get();
  if (account?.account_id !== id || account.mode !== 'live-'+coin+'-dual')
    throw Error('Ledger account mismatch');
}
function verifyExisting(id) {
  for (const coin of ['btc','zec']) {
    const db = read(join(root,coin+'-live','execution.sqlite'));
    try { verifyAccount(db,coin,id); } finally { db.close(); }
  }
}

let phase = 'setup';
async function main() {
  if (init && existsSync(flag)) throw Error('SOL already enabled');
  if (!init && (!existsSync(book) || !existsSync(prices))) throw Error('Missing SOL state');
  await import('../execution/gate-network.mjs');
  const original = version();
  const keys = JSON.parse(execFileSync('python3',[join(root,'live-review/gate_credentials.py')],
    {encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore']}));
  const api = new SolDualGate(keys);
  const provider = new GateioFuturesProvider(resident ? {retries:0} : {});
  let ledger,store;
  try {
    phase='account';
    const id = await api.accountId();
    verifyExisting(id);
    phase='market';
    await api.loadMarkets(true);
    api.verifyOrderSize(symbol,orderContracts);
    if (init) {
      phase='flat-preflight';
      if ((await api.fetchPosition(symbol)).contracts !== 0) throw Error('SOL already held');
      await api.verifyNoOpenOrders(symbol);
      ledger = openLedger(book);
      if (ledger.prepare('SELECT 1 FROM intents LIMIT 1').get() || ledger.prepare('SELECT 1 FROM fills LIMIT 1').get())
        throw Error('Nonempty SOL ledger');
      bindGateAccount(ledger,binding,id);
      store = new SQLiteStore(prices);
      store.db.exec(schema);
    } else if (resident) {
      ledger = openLedger(book);
      store = new SQLiteStore(prices);
    } else {
      ledger = read(book);
      store = {db:read(prices)};
    }
    verifyAccount(ledger,'sol',id);
    let refresh = Date.now()+300000;
    async function cycle(stop) {
      if (resident && !enabled()) { log({status:'disabled'}); return; }
      phase='signal';
      const row = mode==='--check' ? validateTarget(latest(store.db)) : await tickSol(store,provider,{init,stop});
      if (stop.aborted) return;
      if (resident && row===null) {
        log({status:'deferred',phase,reason:'unverified_candles'});
        return;
      }
      const {entryPeriod,trendPeriod,buffer}=liveConfig;
      const info = {bar:row.bar_time,close:row.close,target:row.quantity,orderContracts,enabled:enabled(),
        config:{ma:'EMA',entryPeriod,trendPeriod,buffer}};
      const fresh = () => guard(row,step,!stop.aborted && version()===original && (!resident || enabled()));
      phase='account-check';
      fresh();
      verifyAccount(ledger,'sol',await api.accountId());
      if (Date.now() >= refresh) {
        await api.loadMarkets(true);
        refresh=Date.now()+300000;
      }
      api.verifyOrderSize(symbol,orderContracts);
      if (!resident) {
        phase='reconcile-readonly';
        const p = await api.fetchPosition(symbol);
        const actual = p.side==='short' ? -p.contracts : p.contracts;
        await api.verifyNoOpenOrders(symbol);
        fresh();
        if (ledger.prepare("SELECT 1 FROM intents WHERE status!='done' LIMIT 1").get() ||
            actual !== localPosition(ledger,symbol) || (init && actual !== 0) ||
            (enabled() && actual !== row.quantity)) throw Error('Unaligned SOL account');
        log({...info,status:'verified',actual,minimum:api.market(symbol).limits.amount.min});
        return;
      }
      phase='execute';
      api.checkFresh=fresh;
      try {
        const status = await executeTarget(ledger,api,{strategy,symbol,bar:row.bar_time,target:row.quantity});
        log({...info,status,local:localPosition(ledger,symbol)});
      } finally { delete api.checkFresh; }
    }
    if (resident) {
      const offset = 1200;
      // A restart in the first 1.2 seconds must also wait for the scheduled read.
      const delay = offset - Date.now()%60000;
      if (delay>0) await sleep(delay);
      await runLoop(offset,cycle,true);
    } else await cycle(new AbortController().signal);
  } finally {
    ledger?.close();
    store?.db.close();
    await api.close();
  }
}
main().catch(error=>{
  // Exchange errors may include private request context.
  log({status:'error',phase,error:error.name});
  process.exitCode=1;
});
