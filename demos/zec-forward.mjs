import { DatabaseSync } from 'node:sqlite';
import { renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ema, GateioFuturesProvider, loadCandles } from '../TickWire/dist/index.js';
import { SQLiteStore } from '../TickWire/dist/series/sqlite.js';
import { dualMaTarget } from './futures-optimizer.mjs';
import { trainZec } from './bias-backtest.mjs';

const hour=3600000, size=0.05, fee=0.0005, slip=0.0003;
const fillPrice=(quote,side)=>side>0 ? quote.ask*(1+slip) : quote.bid*(1-slip);
export const book=(side,entry,rule)=>({side,entry,rule,peak:0,realized:0,fees:0,high:100,dd:0,trades:0,takes:0});
export const net=(s,mark)=>s.realized-s.fees+s.side*size*(mark-s.entry);

export function advance(s,target,bar,quote,rule) {
  let take=false;
  if (s.rule && s.side && target===s.side) {
    const favorable=s.side*bar.bias;
    s.peak=Math.max(s.peak,favorable);
    const exit=bar.close*(1-s.side*slip);
    if (s.peak>=s.rule.trigger && s.peak-favorable>=s.rule.retreat &&
        s.side*(exit-s.entry)>fee*(exit+s.entry)) {
      take=true;
      target=0;
    }
  }
  const fills=[];
  function fill(side,action) {
    const price=fillPrice(quote,side);
    const cost=size*price*fee;
    s.fees+=cost;
    fills.push({side,action,price,cost});
    return price;
  }
  if (target!==s.side) {
    if (s.side) {
      const price=fill(-s.side,take?'take':'close');
      s.realized+=s.side*size*(price-s.entry);
      s.trades++;
      if (take) s.takes++;
    }
    s.side=target;
    s.entry=target ? fill(target,'open') : 0;
    s.peak=0;
    s.rule=target ? rule : null;
  }
  const equity=100+net(s,bar.close);
  s.high=Math.max(s.high,equity);
  s.dd=Math.max(s.dd,100*(s.high-equity)/s.high);
  return fills;
}

export function signal(rows,side) {
  const c=rows.slice(-301).map(r=>r.close);
  const entry=ema(c,25), trend=ema(c,30).at(-1), fast=entry.at(-1), close=c.at(-1);
  const target=dualMaTarget(side,close,c.at(-2),trend,fast*1.0035,fast*0.9965,
    entry.at(-2)*1.0035,entry.at(-2)*0.9965,true);
  return {target,fast,trend,close,bias:100*(close/fast-1)};
}

async function run() {
  const source=new DatabaseSync('../data/signals.sqlite',{readOnly:true});
  const store=new SQLiteStore('forward.sqlite');
  const db=store.db;
  db.exec('CREATE TABLE IF NOT EXISTS snapshots(bar INTEGER PRIMARY KEY,state TEXT NOT NULL,fills TEXT NOT NULL)');
  const last=db.prepare('SELECT state FROM snapshots ORDER BY bar DESC LIMIT 1').get();
  let state=last && JSON.parse(last.state);
  const provider=new GateioFuturesProvider();
  const latest=source.prepare('SELECT bar_time FROM zec1h_decisions ORDER BY bar_time DESC LIMIT 1').get().bar_time;
  if (latest>Math.floor(Date.now()/hour)*hour-hour || (state && latest<state.bar)) throw Error('Invalid source clock');
  if (!state || latest>state.bar || !state.sharedFeed) {
    const first=state ? Math.min(state.bar+hour,latest) : latest;
    const rows=await loadCandles({provider,store,instrument:'ZEC/USDT',timeframe:'1h',from:first-1260*hour,to:latest});
    if (rows.length!==1261+(latest-first)/hour || rows.some((r,i)=>!r.closed || r.time!==first+(i-1260)*hour))
      throw Error('Incomplete closed history');
    for (let i=1260;i<rows.length;i++) {
      const bar=rows[i].time;
      const decision=source.prepare('SELECT position_zec,close FROM zec1h_decisions WHERE bar_time=?').get(bar);
      const sourceRows=source.prepare("SELECT time,close FROM candles WHERE provider='gateio-futures' AND symbol='ZEC/USDT' AND timeframe='1h' AND time<=? ORDER BY time DESC LIMIT 301").all(bar).reverse();
      if (!decision || sourceRows.length!==301 || sourceRows.some((r,k)=>r.time!==bar-(300-k)*hour) ||
          decision.close!==sourceRows.at(-1).close) throw Error('Missing original hourly signal');
      const original=Math.sign(decision.position_zec);
      const history=rows.slice(i-1260,i+1);
      const info=signal(sourceRows,state?.bias.side ?? original);
      const differences=sourceRows.filter((r,k)=>r.close!==history[k+960].close).length;
      if (state?.bar===bar) {
        Object.assign(state,{info,differences,sharedFeed:true});
        db.prepare('UPDATE snapshots SET state=? WHERE bar=?').run(JSON.stringify(state),bar);
        continue;
      }
      const quote=bar===latest ? await provider.getQuote('ZEC/USDT') :
        {ask:rows[i+1].open,bid:rows[i+1].open,time:bar+hour};
      if (!(quote.ask>=quote.bid && quote.bid>0) || (bar===latest && !(Math.abs(Date.now()-quote.time)<60000)))
        throw Error('Invalid quote');
      let fills={};
      if (!state) {
        const training=trainZec(history);
        const startPrice=(quote.ask+quote.bid)/2;
        state={started:Date.now(),startPrice,training,next:bar+241*hour,catchup:0,
          original:book(original,startPrice),bias:book(original,startPrice,training.rule)};
      } else {
        if (bar!==latest) state.catchup++;
        if (bar+hour>=state.next) {
          // The new parameters only apply to orders after this candle has closed.
          const fresh=await loadCandles({provider,instrument:'ZEC/USDT',timeframe:'1h',from:bar-1260*hour,to:bar});
          state.training=trainZec(fresh);
          state.next+=240*hour;
        }
        fills.original=advance(state.original,original,info,quote);
        fills.bias=advance(state.bias,info.target,info,quote,state.training.rule);
      }
      Object.assign(state,{bar,info,quoteTime:quote.time,differences,sharedFeed:true});
      db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(bar,JSON.stringify(state),JSON.stringify(fills));
    }
  }
  source.close();
  db.close();
  const quote=await provider.getQuote('ZEC/USDT');
  if (!(quote.ask>=quote.bid && quote.bid>0 && Math.abs(Date.now()-quote.time)<60000)) throw Error('Quote unavailable');
  const mark=(quote.ask+quote.bid)/2;
  const report={...state,mark,observed:Date.now()};
  for (const id of ['original','bias']) report[id]={...state[id],net:net(state[id],mark)};
  writeFileSync('status.tmp',JSON.stringify(report),{mode:0o600});
  renameSync('status.tmp','status.json');
  console.log(new Date().toISOString(),state.bar,state.original.side,state.bias.side);
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await run();
