import assert from 'node:assert/strict';
import test from 'node:test';
import { contractPage } from './market-sources.mjs';
import { gateOverview } from './gate-readonly.mjs';
import {existsSync,readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';

const replayFile=new URL('./paper180.json.gz',import.meta.url);
test('180-day paper fills reconcile to marked equity with both reversal legs charged',
  {skip: !existsSync(replayFile) && 'Requires locally generated paper180.json.gz'}, () => {
  const r=JSON.parse(gunzipSync(readFileSync(replayFile)));
  assert.equal(r.end-r.start,180*86400000);
  for(const [symbol,mult] of Object.entries({BTC:0.0001,ZEC:0.01,ETH:0.01,SOL:1,XRP:10})){
    const {points,events,stats}=r.assets[symbol];
    const step=symbol==='BTC'?900000:3600000;
    assert.equal(points.length,1+(r.end-r.start)/step);
    let pos=0,cash=0,fees=0,peak=0,dd=0,j=0;
    points.forEach(([t,price],i)=>{
      assert.equal(t,r.start+i*step);
      const e=events[j];
      if(e?.time===t){
        assert.equal(e.from,pos);
        const qty=(e.to-pos)*mult;
        assert.equal(e.price,price*(1+Math.sign(qty)*r.slippage));
        const fee=Math.abs(qty)*e.price*r.feeRate;
        fees+=fee;
        cash-=qty*e.price+fee;
        pos=e.to;
        j++;
      }
      const value=cash+pos*mult*price;
      peak=Math.max(value,peak);
      dd=Math.max(dd,peak-value);
    });
    assert.equal(j,events.length);
    assert.ok(Math.abs(stats.net-cash-pos*mult*points.at(-1)[1])<1e-8);
    assert.ok(Math.abs(stats.dd-dd)<1e-8);
    assert.ok(Math.abs(stats.fees-fees)<1e-8);
  }
});

test('live totals include flat contracts and never infer zero on failed history',async()=>{
  let fail=false;
  const client={maskedKey:'test',publicGet:()=>({order_size_min:1,quanto_multiplier:1}),
    signedCall(method,path,{query}={}){
      assert.equal(method,'GET');
      if(path.endsWith('/positions'))return [{contract:'BTC_USDT',size:10,unrealised_pnl:'-1'}];
      if(path.endsWith('/position_close')){
        if(fail)throw Error('unavailable');
        return query.from===1796054400 ? [{contract:'BTC_USDT',pnl:'2'},{contract:'BTC_USDT',pnl:'-0.5'},
          {contract:'ZEC_USDT',pnl:'-3'}] : [];
      }
      return [];
    }};
  const run=async()=> (await gateOverview(client,null,'BTC',new URLSearchParams())).positions;
  assert.deepEqual((await run()).data.map(p=>[p.size,p.realized]),[[10,1.5],[0,-3]]);
  fail=true;
  const incomplete=await run();
  assert.equal(incomplete.closedUnavailable,true);
  assert.equal(incomplete.data[0].realized,null);
});

test('contract pagination uses the entire sorted snapshot for search and clamps the last page', () => {
  const rows = ['BTC/USDT', 'ETH/USDT', 'WBTC/USDT'].map(symbol => ({symbol}));
  const board = {rows, receivedAt: 123};
  assert.deepEqual(contractPage(board, 8, 1, 'btc/'), {
    rows: [rows[2]], receivedAt: 123, total: 3, matched: 2, page: 2, pages: 2,
  });
  assert.deepEqual(contractPage(board, 2, 2, '' ).rows, [rows[2]]);
  assert.deepEqual(contractPage(board, 3, 20, 'ZEC'), {
    rows: [], receivedAt: 123, total: 3, matched: 0, page: 1, pages: 1,
  });
  assert.equal(board.rows.length, 3);
});

test('paper account header requests only the private balance; full view also requests trading history', async () => {
  const paths = [];
  const client = {
    maskedKey: 'test',
    publicGet: () => ({order_size_min: '1', quanto_multiplier: '0.01', mark_price: '10'}),
    signedCall(method, path) {
      assert.equal(method, 'GET');
      paths.push(path);
      return path.endsWith('/accounts') ? {available: '1'} : [];
    },
  };
  const summary = await gateOverview(client, null, 'BTC', new URLSearchParams('scope=summary'));
  assert.deepEqual(paths, ['/api/v4/futures/usdt/accounts']);
  assert.equal(summary.specifications.length, 5);
  assert.equal(summary.balance.data.available, '1');
  assert.ok(summary.balance.data.observedAt > 0 && summary.balance.data.observedAt <= summary.observedAt);
  assert.equal(summary.orders, undefined);
  paths.length = 0;
  const full = await gateOverview(client, null, 'BTC', new URLSearchParams());
  assert.deepEqual(paths.sort(), [
    '/api/v4/account/main_keys',
    '/api/v4/futures/usdt/accounts',
    '/api/v4/futures/usdt/my_trades_timerange',
    '/api/v4/futures/usdt/orders',
    '/api/v4/futures/usdt/orders_timerange',
    '/api/v4/futures/usdt/position_close',
    '/api/v4/futures/usdt/positions',
  ]);
  assert.deepEqual(full.orders.data.rows, []);
  assert.deepEqual(full.fills.data.rows, []);
});
