import test from "node:test";
import assert from "node:assert/strict";
import { fresh, observe, shadow, startBook } from "./observe.mjs";
import * as btc from "../btc-live/ledger.mjs";
import * as zec from "../zec-live/ledger.mjs";

const symbol = "BTC/USDT:USDT";
test("book rejects unrelated, older, crossed, stale and disconnected quotes", () => {
  let socket;
  class Socket {
    constructor() { socket = this; }
    send(data) { assert.deepEqual(JSON.parse(data).payload,["BTC_USDT"]); }
    close() { this.onclose(); }
  }
  const feed = startBook(symbol,Socket);
  socket.onopen();
  function update(u,extra) {
    socket.onmessage({data:JSON.stringify({channel:"futures.book_ticker",event:"update",
      result:{s:"BTC_USDT",u,t:Date.now(),a:"101",b:"100",A:3,B:6,...extra}})});
  }
  update(2);
  update(3,{s:"ZEC_USDT",a:"999"});
  update(1,{a:"102"});
  const q = feed.snapshot();
  assert.deepEqual(shadow(q,"buy",5),{limit:"101",displayedLots:3,coversSize:false});
  assert.deepEqual(shadow(q,"sell",5),{limit:"100",displayedLots:6,coversSize:true});
  assert.equal(fresh(q,q.exchange-1),false);
  assert.equal(feed.snapshot(q.exchange+501),undefined);
  update(3,{b:"102"});
  assert.equal(feed.snapshot(),undefined);
  update(4,{t:Date.now()-1000});
  assert.equal(feed.snapshot(),undefined);
  update(5);
  feed.close();
  assert.equal(feed.snapshot(),undefined);
});

test("shadow reads a new quote per leg and forwards the original market order unchanged",async () => {
  const rows = [],sent = [];
  const venue = {async createOrder(...args){sent.push(args);return {id:"1"};}};
  let quote;
  observe(venue,symbol,1,5,{snapshot:()=>quote},(_,s)=>rows.push(JSON.parse(s)));
  for (const reduceOnly of [true,false]) {
    quote = {ask:reduceOnly?"101":"103",exchange:Date.now(),askSize:6};
    const args = [symbol,"market","buy",5,undefined,{clientOrderId:String(reduceOnly),reduceOnly}];
    await venue.createOrder(...args);
    assert.deepEqual(sent.at(-1),args);
  }
  assert.deepEqual(rows.filter(r=>r.event==="submit").map(r=>r.shadow.limit),["101","103"]);
});

test("a delayed REST response is never used retroactively or awaited by createOrder",async t => {
  const rows = [];
  const reply = Promise.withResolvers();
  t.mock.method(globalThis,"fetch",()=>reply.promise);
  const venue = {async verifyNoOpenOrders(){},async createOrder(){return {id:"1"};}};
  observe(venue,symbol,1,5,undefined,(_,s)=>rows.push(JSON.parse(s)));
  await venue.verifyNoOpenOrders();
  await venue.createOrder(symbol,"market","buy",5,undefined,{clientOrderId:"a"});
  reply.resolve({json:async()=>[{contract:"BTC_USDT",highest_bid:1,lowest_ask:2,cur_time:Date.now()}]});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(rows[0].pre.unavailable,true);
  assert.equal(rows[0].shadow,null);
  await venue.createOrder(symbol,"market","buy",5,undefined,{clientOrderId:"b"});
  assert.equal(rows.at(-1).pre.source,"rest");
});

for (const [coin,ledger] of Object.entries({btc,zec})) {
  test(coin+" preflight overlaps both reads but never submits if either fails",async t=>{
    const db = ledger.openLedger(":memory:");
    t.after(()=>db.close());
    for (const fail of ["position","orders"]) {
      const pending = Promise.withResolvers();
      const calls = [];
      const venue = {
        async fetchPosition(){calls.push("position");await pending.promise;
          if(fail==="position") throw Error(fail);
          return {contracts:0};},
        async verifyNoOpenOrders(){calls.push("orders");await pending.promise;
          if(fail==="orders") throw Error(fail);},
        async createOrder(){calls.push("submit");},
      };
      const result = ledger.executeTarget(db,venue,{strategy:coin,bar:1,symbol,target:5});
      assert.deepEqual(calls,["position","orders"]);
      pending.resolve();
      await assert.rejects(result,new RegExp(fail));
      assert.equal(db.prepare("select count(*) n from intents").get().n,0);
      assert.equal(calls.length,2);
    }
  });
}
