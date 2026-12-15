// Standalone public test. No account, signal database or order endpoints.
import { setTimeout as wait } from "node:timers/promises";
import { channel } from "node:diagnostics_channel";
import { startBook, shadow } from "./observe.mjs";

const coins = ["BTC","ZEC"];
const started = Date.now();
const feeds = coins.map(c => startBook(c+"/USDT:USDT"));
let connections = 0;
channel("undici:client:connected").subscribe(() => connections++);
function summary(values) {
  const sorted = values.slice().sort((a,b) => a-b);
  const at = p => sorted[Math.ceil(p*sorted.length)-1];
  return {n:sorted.length,p50:at(.5),p95:at(.95),max:sorted.at(-1)};
}
async function probe(coin,feed) {
  const times = [], ages = [], seen = new Set();
  let cold, first, covered = 0, errors = 0, samples = 0;
  const timer = setInterval(() => {
    samples++;
    const q = feed.snapshot();
    if (!q) return;
    first ??= Date.now()-started;
    ages.push(Date.now()-q.exchange);
    seen.add(q.exchange);
    if (shadow(q,"buy",5).coversSize && shadow(q,"sell",5).coversSize) covered++;
  },100);
  try {
    for (let i=0; i<11; i++) {
      const t = performance.now();
      try {
        const response = await fetch("https://api.gateio.ws/api/v4/futures/usdt/tickers?contract="+coin+"_USDT",
          {signal:AbortSignal.timeout(3000),redirect:"error"});
        const rows = await response.json();
        if (!response.ok || rows[0]?.contract !== coin+"_USDT") throw Error("invalid ticker");
        const ms = Math.round(performance.now()-t);
        if (!i) cold = ms;
        else times.push(ms);
      } catch (e) {
        if (++errors === 1) console.error(coin,e.cause?.code ?? e.name);
        if (errors >= 3) break;
      }
      await wait(500);
    }
  } finally { clearInterval(timer); }
  if (errors || !ages.length) process.exitCode = 1;
  return {coin,coldMs:cold,subsequentMs:summary(times),errors,firstBookMs:first,
    samples,freshAgeMs:summary(ages),distinctBookTimes:seen.size,bothSidesAtLeast5:covered};
}
try {
  const results = await Promise.all(coins.map((coin,i) => probe(coin,feeds[i])));
  console.log(JSON.stringify({started:new Date(started),connections,results},null,2));
} finally { for (const feed of feeds) feed.close(); }
