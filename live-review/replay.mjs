import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";

// Deployed reviews live under gate-io/live-review; the service is one level above gate-io.
const root = new URL(existsSync(new URL('../resident/signal.mjs',import.meta.url)) ? '../' : '../../',import.meta.url);
const {btcStrategy,hourlyStrategies,specs} = await import(new URL('resident/signal.mjs',root));
const {dualMaTarget} = await import(new URL('demos/futures-optimizer.mjs',root));

process.umask(0o077);
const review = new DatabaseSync(join(homedir(),"gate-io","live-review/live-analytics.sqlite"));
review.exec("PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS indicators(coin TEXT,bar INTEGER,data TEXT,PRIMARY KEY(coin,bar))");
const settings = {BTC:btcStrategy,ZEC:hourlyStrategies.ZEC};
const insert = review.prepare("INSERT OR IGNORE INTO indicators VALUES(?,?,?)");
for (const coin of ["BTC","ZEC"]) {
  let source;
  try {
    source = new DatabaseSync(join(homedir(),"gate-io",coin.toLowerCase()+"-live","signals.sqlite"),{readOnly:true});
    replay(coin,source);
    if(coin==='BTC') replay('BTC8H',source);
  } catch (error) {
    console.error(coin,"signal replay failed",error.code ?? error.name);
    process.exitCode=1;
  } finally { source?.close(); }
}
function replay(coin,source) {
  const candles = source.prepare("SELECT time,close FROM candles WHERE provider='gateio-futures' AND symbol=? AND timeframe=? AND time BETWEEN ? AND ? ORDER BY time");
  const {entryPeriod,trendPeriod,buffer,average} = settings[coin==='BTC8H'?'BTC':coin];
  const [,period,step,warm] = coin==="BTC8H" ? ["BTC","8h",28800000,800] : coin==="BTC" ? specs.btc15 : specs.zec1h;
  const asset=coin==='BTC8H'?'BTC':coin;
  const column = "position_"+asset.toLowerCase();
  const decisions = review.prepare("SELECT bar,data FROM decision WHERE coin=? AND NOT EXISTS (SELECT 1 FROM indicators WHERE coin=decision.coin AND bar=decision.bar) ORDER BY bar").all(coin);
  for (const {bar,data} of decisions) {
    const decision = JSON.parse(data);
    const prev = review.prepare("SELECT data FROM decision WHERE coin=? AND bar<? ORDER BY bar DESC LIMIT 1").get(coin,bar);
    const prior = prev ? Math.sign(JSON.parse(prev.data)[column]) : 0;
    let side = prior;
    const start = bar-(warm+decision.missed_bars)*step;
    const rows = candles.all(asset+"/USDT",period,start,bar);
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
