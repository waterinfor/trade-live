import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

test('paper ticks overlap only across strategies and isolate failed signals',
  {skip:process.platform!=='linux',timeout:25000},async t=>{
    const dir=mkdtempSync(join(tmpdir(),'paper-tick-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const cwd=join(dir,'paper');
    mkdirSync(join(cwd,'bin'),{recursive:true});
    mkdirSync(join(dir,'live-review'));
    copyFileSync(new URL('../moni-run.sh',import.meta.url),join(cwd,'run.sh'));
    writeFileSync(join(cwd,'bin/node'),`#!/bin/bash
set -eu
case "$1" in
  demos/btc15-paper.mjs) id=$2 ;;
  demos/zec1h-paper.mjs) id=\${2,,}1h ;;
  execution/worker.mjs) echo "worker \${!#}" >>data/calls; exit 0 ;;
  *) exit 2 ;;
esac
echo "signal $id" >>data/calls
if [[ $id == sol1h ]]; then
  for i in {1..300}; do [[ -f data/release ]] && exit 0; sleep .04; done
  exit 3
fi
if [[ $id == eth1h && -f data/fail ]]; then exit 17; fi
`,{mode:0o700});
    const data=file=>join(cwd,'data',file);
    const run=()=>once(spawn('bash',['run.sh','--publish'],{cwd,stdio:'ignore'}),'exit');
    const first=run();
    try {
      for(let i=0;i<200;i++){
        if(existsSync(data('latest.log')) && existsSync(data('parallel/sol1h.next')) &&
          readFileSync(data('latest.log'),'utf8').match(/ done$/gm)?.length===5) break;
        await sleep(25);
      }
      assert.equal(readFileSync(data('latest.log'),'utf8').match(/ done$/gm)?.length,5);
      // The snapshot may already contain a result while its owner is still archiving it.
      for(const id of ['btc8h','zec1h','eth1h','xrp1h','btc6h']){
        execFileSync('flock',['-w','2',data('parallel/'+id+'.lock'),'true']);
      }
      writeFileSync(data('fail'),'');
      assert.deepEqual(await run(),[1,null],readFileSync(data('calls'),'utf8'));
      assert.match(readFileSync(data('latest.log'),'utf8'),/eth1h failed phase=signal rc=17/);
    } finally {
      writeFileSync(data('release'),'');
      await first;
    }
    assert.deepEqual(await first,[0,null]);
    const calls=readFileSync(data('calls'),'utf8').trim().split('\n');
    for(const id of ['btc8h','zec1h','eth1h','sol1h','xrp1h','btc6h']){
      assert.equal(calls.filter(x=>x==='signal '+id).length,id==='sol1h'?1:2);
      assert.equal(calls.filter(x=>x==='worker '+id).length,['eth1h','sol1h'].includes(id)?1:2);
    }
  });
