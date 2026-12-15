import test from 'node:test';
import assert from 'node:assert/strict';
import { gateOverview, tradeRounds } from './gate-readonly.mjs';

test('read all pages before pairing and account for signed funding only on the held contract', async () => {
  const fills = Array.from({length:101}, (_,i) => ({
    trade_id:i, contract:'BTC_USDT', create_time:200-i, size:i ? 1 : -100,
    close_size:i ? 0 : 100, fee:0.01, price:i ? 100+i : 151,
  }));
  const offsets = [];
  const client = {
    maskedKey:'test',
    publicGet:async () => ({order_size_min:1,quanto_multiplier:1}),
    async signedCall(method,path,{query} = {}) {
      assert.equal(method,'GET');
      if (path.endsWith('/my_trades_timerange')) {
        offsets.push(query.offset);
        return fills.slice(query.offset,query.offset+query.limit);
      }
      if (path.endsWith('/account_book')) return query.type === 'pnl'
        ? [{contract:'BTC_USDT',trade_id:0,change:50}]
        : [{contract:'BTC_USDT',time:103,change:-2},{contract:'ZEC_USDT',time:105,change:1}];
      return [];
    },
  };
  const data = await gateOverview(client,null,'BTC',new URLSearchParams('rounds=1&from=90&to=210'));
  assert.deepEqual(offsets,[0,100]);
  const [round] = data.fills.data.rounds;
  assert.equal(round.parts.length,101);
  assert.equal(round.entry,150.5);
  assert.equal(round.exit,151);
  assert.ok(Math.abs(round.net-46.99)<1e-9);
});

test('separate reversal legs, including fee proration and missing ledger cases', () => {
  const fills = [
    {time:4000,size:-2,closeQty:2,price:6,fee:1,pnl:2},
    {time:2000,size:3,closeQty:1,price:5,fee:3,pnl:4},
    {time:1000,size:-1,closeQty:0,price:9,fee:1},
  ];
  const [long,short] = tradeRounds(fills,[{time:3,change:1}]);
  assert.equal(long.net,0);
  assert.equal(short.net,2);
  assert.equal(tradeRounds(fills,undefined)[0].net,null);
  assert.equal(tradeRounds(fills.slice(0,1),[])[0].net,null);
  assert.equal(tradeRounds(fills.slice(1),[])[0].net,null);
});
