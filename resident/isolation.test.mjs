import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,copyFileSync,renameSync,existsSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';

test('the two lightweight imports use the same Gate class as the CCXT registry',async()=>{
  const btc=await import('../btc-live/gate-remote.mjs');
  const zec=await import('../zec-live/gate-remote.mjs');
  const {gate}=await import('ccxt');
  assert.equal(Object.getPrototypeOf(btc.RemoteGate),gate);
  assert.equal(Object.getPrototypeOf(zec.RemoteGate),gate);
});

// Exercise the real launcher with a temporary HOME, no network or exchange client.
test('one supervised worker per lock, independent restart and read-only checks',
  {skip:process.platform!=='linux'},t=>{
    const home=mkdtempSync(join(tmpdir(),'resident-test-'));
    t.after(()=>rmSync(home,{recursive:true,force:true}));
    const put=(path,content='')=>{
      const file=join(home,path);
      mkdirSync(dirname(file),{recursive:true});
      writeFileSync(file,content);
    };
    put('package.json','{"type":"module"}');
    put('resident/schedule.mjs',`
      export const closedBar=()=>0; export const guard=()=>{};
      export async function runLoop(_,cycle){
        for (let i=0;i<3;i++) await cycle(new AbortController().signal);
      }`);
    put('resident/signal.mjs',`
      export async function tickLive(id) {
        if(id.startsWith(process.env.FAIL_COIN||'none')) throw Error('fixture');
      }`);
    put('execution/gate-network.mjs');
    put('live-review/observe.mjs','export const startBook=()=>({snapshot:()=>true,close(){}}),observe=()=>{};');
    put('TickWire/dist/index.js','export class GateioFuturesProvider {}');
    put('TickWire/dist/series/sqlite.js',`
      import {DatabaseSync} from 'node:sqlite';
      export class SQLiteStore { constructor(p){this.db=new DatabaseSync(p)} }`);
    for(const f of ['live','size','btc-handoff'])copyFileSync(new URL(f+'.mjs',import.meta.url),join(home,'resident',f+'.mjs'));
    put('gate-io/live-review/gate_credentials.py','print("{}")');
    put('gate-io/api-key.yaml');
    put('gate-io/LIVE_ENABLED');
    mkdirSync(join(home,'gate-io/moni-trade/data'),{recursive:true});
    const run=(args,fail='')=>spawnSync(process.execPath,['resident/live.mjs',...args],{
      cwd:home,env:{HOME:home,WATCHDOG_USEC:'120000000',PATH:'/usr/bin:/bin',FAIL_COIN:fail},encoding:'utf8',timeout:10000});
    const sql=code=> {
      const r=spawnSync(process.execPath,['--input-type=module','-e',
        "import {DatabaseSync} from 'node:sqlite';"+code],{cwd:home,encoding:'utf8'});
      assert.equal(r.status,0,r.stderr);
    };
    assert.notEqual(run(['--resident']).status,0);
    assert.notEqual(run(['--resident','sol']).status,0);
    for(const [coin,id,qty,n] of [['btc','btc15',-0.001,10],['zec','zec1h',-0.2,20]]){
      const unit=readFileSync(new URL('trade-live-'+coin+'.service',import.meta.url),'utf8');
      assert.ok(unit.includes('flock -n -F '+coin+'-live/worker.lock '));
      assert.ok(unit.includes('live.mjs --resident '+coin+'\n'));
      put('gate-io/'+coin+'-live/LIVE_ENABLED');
      assert.notEqual(run(['--check',coin]).status,0);
      sql(`new DatabaseSync("gate-io/${coin}-live/signals.sqlite").exec("CREATE TABLE ${id}_decisions(bar_time,observed_at,position_${coin});INSERT INTO ${id}_decisions VALUES(1,2,${qty})");
        new DatabaseSync("gate-io/${coin}-live/execution.sqlite").exec("CREATE TABLE gate_account(id,mode,account_id); INSERT INTO gate_account VALUES(1,'live-${coin}-dual','fixture'); CREATE TABLE intents(status)");`);
      put(coin+'-live/'+coin+'-dual.mjs',`
        export const orderContracts=${n};
        export class ${coin==='btc'?'Btc':'Zec'}DualGate {
          accountId(){return 'fixture'} loadMarkets(){} verifyOrderSize(){} close(){}
          fetchPosition(){return {side:'short',contracts:${n}}}
          verifyNoOpenOrders(){} fetchOrder(){} fetchOrderFills(){} market(){}
          createOrder(){throw Error('unexpected order')}
        }`);
      put(coin+'-live/ledger.mjs',`
        import {DatabaseSync} from 'node:sqlite';
        export const openLedger=p=>new DatabaseSync(p),localPosition=()=>-${n};
        export function executeTarget(db,api,signal){
          if(signal.target!==-${n})throw Error('changed position');
          return 'aligned';
        }`);
      // The BTC-only run occurs before any ZEC files even exist.
      const check=run(['--check',coin]);
      assert.equal(check.status,0,check.stderr);
      assert.equal(JSON.parse(check.stdout).actual,-n);
      const normal=run(['--resident',coin]);
      assert.equal(normal.status,0,normal.stderr);
    }
    const log=coin=>readFileSync(join(home,'gate-io',coin+'-live','worker.log'),'utf8');
    const zec=log('zec');
    assert.equal(run(['--resident','btc'],'btc').status,1);
    assert.equal(log('zec'),zec);
    assert.equal(run(['--resident','zec'],'btc').status,0);
    assert.equal(log('zec').match(/aligned/g).length,6);
    const summary=readFileSync(join(home,'gate-io/moni-trade/data/latest.log'),'utf8');
    assert.deepEqual(summary.trim().split('\n').map(x=>JSON.parse(x).strategy),['btc15','zec1h']);
    const btc=join(home,'gate-io/btc-live/signals.sqlite');
    renameSync(btc,join(home,'gate-io/moni-trade/data/signals.sqlite'));
    assert.match(run(['--resident','btc']).stderr,/Missing btc signal database/);
    assert.equal(existsSync(btc),false);
    assert.equal(run(['--resident','zec']).status,0);
  });
