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

export function observe(venue, symbol, bar, target) {
  const contract = symbol.split("/")[0] + "_USDT";
  const readAt = Date.now();
  function log(event, fields) {
    try {
      const file = join(homedir(),"gate-io", "live-review", "execution.jsonl");
      const row = {event, contract, bar, target, readAt, time:Date.now(), ...fields};
      appendFileSync(file, JSON.stringify(row) + "\n", {mode:0o600});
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
      return {request,received:Date.now(),exchange:q.cur_time,bid:q.highest_bid,ask:q.lowest_ask,mark:q.mark_price};
    } catch {
      return {request, unavailable:true};
    }
  }
  const original = venue.createOrder.bind(venue);
  let pending = quote();
  venue.createOrder = async (...args) => {
    const client = args[5].clientOrderId;
    const before = pending;
    const submitted = Date.now();
    log("submit",{client,submitted,side:args[2],size:args[3]});
    try {
      const order = await original(...args);
      const acknowledged = Date.now();
      log("ack",{client,submitted,acknowledged,id:order.id});
      pending = quote();
      Promise.all([before,pending]).then(([pre,post]) => log("quotes",{client,submitted,pre,post}));
      return order;
    } catch (error) {
      log("order_error",{client,submitted,reason:error.name});
      throw error;
    }
  };
}
