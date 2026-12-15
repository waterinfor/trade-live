import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

export async function readSignal(statement, step) {
  const deadline = Date.now() + 12000;
  let row = statement.get();
  while (row && row.bar_time < Math.floor(Date.now()/step)*step-step && Date.now() < deadline) {
    await wait(150);
    row = statement.get();
  }
  return row;
}

const channel = "futures.book_ticker";
const maxAge = 500;

export function fresh(q, now) {
  return !!q && [q.received,q.exchange].every(t =>
    Number.isSafeInteger(t) && t <= now && now - t <= maxAge) &&
    +q.bid > 0 && +q.ask >= +q.bid && Number.isFinite(+q.ask);
}

// Each worker lives for a single decision. Start the feed during market loading.
export function startBook(symbol, Socket = WebSocket) {
  const contract = symbol.split("/")[0] + "_USDT";
  let socket, latest, stopped = false, high = 0;
  function close() {
    stopped = true;
    latest = undefined;
    try { socket?.close(); } catch {}
  }
  try {
    socket = new Socket("wss://fx-ws.gateio.ws/v4/ws/usdt");
    socket.onerror = socket.onclose = () => { stopped = true; latest = undefined; };
    socket.onopen = () => {
      if (stopped) return;
      try {
        socket.send(JSON.stringify({channel,event:"subscribe",payload:[contract],time:Math.floor(Date.now()/1000)}));
      } catch { close(); }
    };
    socket.onmessage = ({data}) => {
      if (stopped) return;
      try {
        const msg = JSON.parse(data);
        if (msg.error) return close();
        const r = msg.result;
        if (msg.channel !== channel || msg.event !== "update" || r?.s !== contract) return;
        if (!Number.isSafeInteger(r.u) || r.u <= high) return;
        high = r.u;
        const received = Date.now();
        const q = {source:"ws",received,exchange:Number(r.t),bid:r.b,ask:r.a,
          bidSize:Math.abs(Number(r.B)),askSize:Math.abs(Number(r.A))};
        latest = fresh(q,received) ? q : undefined;
      } catch { latest = undefined; }
    };
  } catch { close(); }
  return {snapshot(now = Date.now()) { return fresh(latest,now) ? latest : undefined; }, close};
}

export function shadow(q, side, size) {
  if (!q || q.unavailable) return null;
  const buy = side === "buy";
  const depth = buy ? q.askSize : q.bidSize;
  return {limit:buy ? q.ask : q.bid, displayedLots:depth ?? null,
    coversSize:Number.isFinite(depth) ? depth >= size : null};
}

export function observe(venue, symbol, bar, target, feed, write = appendFileSync) {
  const contract = symbol.split("/")[0] + "_USDT";
  const readAt = Date.now();
  function log(event, fields) {
    try {
      const file = join(homedir(),"gate-io", "live-review", "execution.jsonl");
      const row = {event, contract, bar, target, readAt, time:Date.now(), ...fields};
      write(file, JSON.stringify(row) + "\n", {mode:0o600});
    } catch {
      console.error("Error: execution telemetry unavailable");
    }
  }
  async function quote() {
    const request = Date.now();
    try {
      const url = "https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=" + contract;
      const response = await fetch(url, {redirect:"error", signal:AbortSignal.timeout(2000)});
      const [q] = await response.json();
      if (q.contract !== contract || !(+q.highest_bid>0 && +q.lowest_ask>=+q.highest_bid))
        throw Error("invalid quote");
      return {source:"rest",request,received:Date.now(),exchange:Number(q.cur_time),bid:q.highest_bid,ask:q.lowest_ask,mark:q.mark_price};
    } catch {
      return {request, unavailable:true};
    }
  }
  const original = venue.createOrder.bind(venue);
  let fallback, refreshing = false;
  function refresh() {
    if (refreshing || feed?.snapshot()) return;
    refreshing = true;
    void quote().then(q => { fallback = q; refreshing = false; });
  }
  // Overlap the fallback with each preflight, including the second leg of a reversal.
  const timings = [];
  for (const name of ["fetchPosition","verifyNoOpenOrders","fetchOrder","fetchOrderFills"]) {
    if (!venue[name]) continue;
    const read = venue[name].bind(venue);
    venue[name] = async (...args) => {
      if (name === "verifyNoOpenOrders") refresh();
      const start = Date.now();
      try { return await read(...args); }
      finally { timings.push({name,start,ms:Date.now()-start}); }
    };
  }
  venue.createOrder = async (...args) => {
    const client = args[5].clientOrderId;
    const submitted = Date.now();
    const pre = feed?.snapshot(submitted) ?? (fresh(fallback,submitted) ? fallback : {unavailable:true});
    log("submit",{client,submitted,side:args[2],size:args[3],reduceOnly:args[5].reduceOnly,
      reads:timings.splice(0),ageMs:pre.unavailable ? null : submitted-pre.exchange,
      pre,shadow:shadow(pre,args[2],args[3])});
    try {
      const order = await original(...args);
      const acknowledged = Date.now();
      log("ack",{client,submitted,acknowledged,id:order.id});
      const post = feed?.snapshot(acknowledged);
      log("quotes",{client,submitted,pre,post:post && post.received>submitted ? post : {unavailable:true}});
      return order;
    } catch (error) {
      log("order_error",{client,submitted,reason:error.name});
      throw error;
    }
  };
}
