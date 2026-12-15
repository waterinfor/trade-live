import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { ema } from "../moni-trade/TickWire/dist/index.js";
import { dualMaTarget } from "../moni-trade/demos/futures-optimizer.mjs";
import { hourlyStrategies } from "../moni-trade/demos/zec1h-paper.mjs";
import { readFileSync } from "node:fs";

process.umask(0o077);
const source = new DatabaseSync(join(homedir(),"gate-io","moni-trade/data/signals.sqlite"),{readOnly:true});
const review = new DatabaseSync(join(homedir(),"gate-io","live-review/live-analytics.sqlite"));
review.exec("PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS indicators(coin TEXT,bar INTEGER,data TEXT,PRIMARY KEY(coin,bar))");
const btc = readFileSync(join(homedir(),"gate-io","moni-trade/demos/btc15-paper.mjs"),"utf8");
const settings = {
  BTC: {entryPeriod:Number(btc.match(/entry = ema\(closes,(\d+)/)[1]),
        trendPeriod:Number(btc.match(/trend = ema\(closes,(\d+)/)[1]),
        buffer:Number(btc.match(/const buffer = ([\d.]+)/)[1]),average:ema},
  ZEC: hourlyStrategies.ZEC
};
const insert = review.prepare("INSERT OR IGNORE INTO indicators VALUES(?,?,?)");
const candles = source.prepare("SELECT time,close FROM candles WHERE provider='gateio-futures' AND symbol=? AND timeframe=? AND time BETWEEN ? AND ? ORDER BY time");
for (const coin of ["BTC","ZEC"]) {
  const {entryPeriod,trendPeriod,buffer,average} = settings[coin];
  const period = coin==="BTC" ? "15m" : "1h";
  const step = coin==="BTC" ? 900000 : 3600000;
  const warm = coin==="BTC" ? 800 : Math.max(300,trendPeriod*8);
  const column = "position_"+coin.toLowerCase();
  const decisions = review.prepare("SELECT bar,data FROM decision WHERE coin=? AND NOT EXISTS (SELECT 1 FROM indicators WHERE coin=decision.coin AND bar=decision.bar) ORDER BY bar").all(coin);
  for (const {bar,data} of decisions) {
    const decision = JSON.parse(data);
    const prev = review.prepare("SELECT data FROM decision WHERE coin=? AND bar<? ORDER BY bar DESC LIMIT 1").get(coin,bar);
    const prior = prev ? Math.sign(JSON.parse(prev.data)[column]) : 0;
    let side = prior;
    const start = bar-(warm+decision.missed_bars)*step;
    const rows = candles.all(coin+"/USDT",period,start,bar);
    if (rows.length!==warm+decision.missed_bars+1 || rows.some((r,i)=>r.time!==start+i*step)) continue;
    const closes = rows.map(r=>r.close);
    const entry = average(closes,entryPeriod);
    const trend = average(closes,trendPeriod);
    for (let i=warm;i<rows.length;i++) {
      side = dualMaTarget(side,closes[i],closes[i-1],trend[i],entry[i]*(1+buffer),entry[i]*(1-buffer),
                          entry[i-1]*(1+buffer),entry[i-1]*(1-buffer),true);
    }
    const target = Math.sign(decision[column]);
    insert.run(coin,bar,JSON.stringify({entryPeriod,trendPeriod,buffer,prior,target,replayed:side,
      entry:entry.at(-1),trend:trend.at(-1),previousClose:closes.at(-2),previousEntry:entry.at(-2),
      upper:entry.at(-1)*(1+buffer),lower:entry.at(-1)*(1-buffer),matches:side===target && closes.at(-1)===decision.close}));
  }
}
review.close();
source.close();
