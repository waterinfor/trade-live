import test from "node:test";
import assert from "node:assert/strict";
import { BtcDualGate, positionFromLegs, symbol } from "./btc-dual.mjs";
import { executeTarget, openLedger } from "./ledger.mjs";

const legs = (long,short) => [
  {contract:"BTC_USDT",mode:"dual_long",size:long},
  {contract:"BTC_USDT",mode:"dual_short",size:short},
];
test("read the two legs independently",() => {
  assert.equal(positionFromLegs(legs(0,-1)).side,"short");
  for (const rows of [legs(1,-1),legs(6,0),legs(0,1),[],legs(0,0).slice(1)])
    assert.throws(()=>positionFromLegs(rows));
});

test("five-lot reversal waits for the close fill and flat venue, including restart", async () => {
  const db = openLedger(":memory:");
  const venue = new BtcDualGate("live",{apiKey:"fixture",secret:"fixture"});
  const market = {id:"BTC_USDT",symbol,contractSize:0.0001,active:true,linear:true,
    settle:"USDT",precision:{amount:1},limits:{amount:{min:1}},info:{in_delisting:false}};
  venue.market = () => market;
  venue.verifyNoOpenOrders = async () => {};
  const orders = [];
  let qty = 0, delayClose = true;
  venue.privateFuturesGetSettleDualCompPositionsContract = async () => legs(Math.max(qty,0),Math.min(qty,0));
  venue.privateFuturesPostSettleOrders = async r => {
    assert.equal(Math.abs(r.size),5);
    assert.equal(r.reduce_only,qty !== 0);
    if (r.reduce_only) assert.equal(r.size,-qty);
    const o = {id:String(orders.length+1),clientOrderId:r.text,symbol,amount:5,
      side:r.size>0?"buy":"sell",reduceOnly:r.reduce_only,status:"closed",filled:5};
    if (delayClose && r.reduce_only) {o.status="open";o.filled=0;}
    else qty+=r.size;
    orders.push(o);
    return o;
  };
  venue.parseOrder = o => o;
  venue.fetchOrder = async id => orders.find(o=>o.id===id || o.clientOrderId===id);
  venue.fetchOrderFills = async o => o.filled ? [{id:o.id,order:o.id,symbol,side:o.side,
    amount:5,price:50000,fee:{currency:"USDT",cost:0.001}}] : [];
  const run = (bar,target) => executeTarget(db,venue,{strategy:"btc15-dual",symbol,bar,target});
  try {
    assert.equal(await run(1,5),"aligned");
    assert.equal(await run(2,-5),"pending");
    assert.equal(await run(2,-5),"pending");
    assert.equal(orders.length,2);
    Object.assign(orders[1],{filled:5,status:"closed"});
    await assert.rejects(run(2,-5),/Position and fills disagree/);
    assert.equal(orders.length,2);
    qty=0; delayClose=false;
    assert.equal(await run(2,-5),"aligned");
    assert.equal(await run(3,5),"aligned");
    assert.equal(await run(4,0),"aligned");
    assert.deepEqual(orders.map(o=>[o.side,o.reduceOnly]),[
      ["buy",false],["sell",true],["sell",false],["buy",true],["buy",false],["sell",true],
    ]);
    assert.throws(()=>venue.verifyOrderSize(symbol,1));
  } finally {db.close();await venue.close();}
});
