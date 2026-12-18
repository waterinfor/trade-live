import test from 'node:test';
import assert from 'node:assert/strict';
import * as btc from '../btc-live/btc-dual.mjs';
import * as zec from '../zec-live/zec-dual.mjs';
import * as btcLedger from '../btc-live/ledger.mjs';
import * as zecLedger from '../zec-live/ledger.mjs';
import { specs } from './signal.mjs';
import { effectiveTarget } from './size.mjs';

for(const [id,mod,Gate,book,goal,mult] of [
  ['btc15',btc,btc.BtcDualGate,btcLedger,10,0.0001],
  ['zec1h',zec,zec.ZecDualGate,zecLedger,20,0.01],
]){
  for(const sign of [1,-1]) test(id+' keeps five until exit and recovers a lost close acknowledgement '+sign,async t=>{
    const {symbol,orderContracts}=mod;
    assert.equal(orderContracts,goal);
    assert.equal(specs[id][6],goal*mult);
    const strategy=id+'-dual',contract=symbol.split('/')[0]+'_USDT';
    const db=book.openLedger(':memory:');
    const venue=new Gate('live',{apiKey:'fixture',secret:'fixture'});
    t.after(async()=>{db.close();await venue.close()});
    let pos=sign*5;
    db.prepare("INSERT INTO intents VALUES('old',?,?,1,'open',?,0,'old','done')").run(strategy,symbol,pos);
    db.prepare("INSERT INTO fills VALUES(?,'old','old',?,10,0)").run(symbol,pos);
    db.prepare("INSERT INTO checkpoints VALUES(?,2)").run(strategy);
    venue.market=()=>({contractSize:mult,active:true,linear:true,settle:'USDT',precision:{amount:1},limits:{amount:{min:1}},info:{in_delisting:false}});
    venue.ledgerPosition=()=>book.localPosition(db,symbol);
    venue.verifyNoOpenOrders=async()=>{};
    venue.privateFuturesGetSettleDualCompPositionsContract=async()=>[
      {contract,mode:'dual_long',size:Math.max(pos,0)},{contract,mode:'dual_short',size:Math.min(pos,0)}];
    const orders=[];
    venue.privateFuturesPostSettleOrders=async r=>{
      const order={id:'new'+orders.length,clientOrderId:r.text,symbol,amount:Math.abs(r.size),
        filled:Math.abs(r.size),reduceOnly:r.reduce_only,status:'closed',side:r.size>0?'buy':'sell'};
      orders.push(order);pos+=r.size;
      if(orders.length===1) throw Error('lost acknowledgement');
      return order;
    };
    venue.parseOrder=o=>o;
    venue.fetchOrder=async key=>orders.find(o=>o.id===key||o.clientOrderId===key);
    venue.fetchOrderFills=async o=>[{id:o.id,order:o.id,symbol,side:o.side,amount:o.amount,price:10,fee:{currency:'USDT',cost:0.01}}];
    const run=(bar,target)=>book.executeTarget(db,venue,{strategy,symbol,bar,target});
    await assert.rejects(venue.createOrder(symbol,'market',sign>0?'buy':'sell',goal,undefined,{clientOrderId:'t-'+'9'.repeat(24),reduceOnly:false}),/Unexpected position/);
    const cycle=(bar,side)=>run(bar,effectiveTarget(side,venue.ledgerPosition(),goal));
    assert.equal(await cycle(2,sign),'aligned');
    assert.equal(await cycle(3,sign),'aligned');
    assert.equal(orders.length,0);
    assert.equal(pos,5*sign);
    await assert.rejects(cycle(4,-sign),/lost acknowledgement/);
    assert.equal(await cycle(4,-sign),'aligned');
    assert.equal(await cycle(4,-sign),'aligned');
    assert.deepEqual(orders.map(o=>[o.amount,o.reduceOnly]),[[5,true],[goal,false]]);
    assert.equal(pos,-sign*goal);
    assert.throws(()=>venue.verifyOrderSize(symbol,5));
    assert.equal(await cycle(5,0),'aligned');
    assert.equal(pos,0);
    assert.equal(await cycle(6,sign),'aligned');
    assert.equal(pos,sign*goal);
    assert.deepEqual(orders.slice(2).map(o=>[o.amount,o.reduceOnly]),[[goal,true],[goal,false]]);
  });
}
