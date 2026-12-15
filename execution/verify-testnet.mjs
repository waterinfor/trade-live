import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { connectGate } from "./gate-remote.mjs";
import { executeTarget, localPosition, openLedger } from "./ledger.mjs";

const symbol = "BTC/USDT:USDT";
const gate = connectGate("testnet");
const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
try {
  await gate.loadMarkets();
  await gate.accountId();
  await gate.verifyNoOpenOrders(symbol);
  assert.equal((await gate.fetchPosition(symbol)).contracts, 0, "Use a flat BTC testnet account");
  const market = gate.market(symbol);
  const target = market.limits.amount.min;
  gate.verifyOrderSize(symbol, target);
  const quote = await gate.fetchOrderBook(symbol, 5);
  const bid = quote.bids[0]?.[0];
  assert(bid > 0, "Missing testnet bid");
  const stateDir = resolve("data/testnet-verification");
  mkdirSync(stateDir, { recursive: true });
  const state = mkdtempSync(join(stateDir, "run-"));
  const sourcePath = join(state, "signals.sqlite");
  const ledgerPath = join(state, "execution-testnet.sqlite");
  console.log("Testnet state directory", state);
  const source = new DatabaseSync(sourcePath);
  const bar = Date.now();
  try {
    source.exec("CREATE TABLE btc15_decisions(bar_time INTEGER PRIMARY KEY, position_btc REAL, close REAL)");
    source.prepare("INSERT INTO btc15_decisions VALUES(?,?,?)").run(bar, target * market.contractSize, bid);
    function run(...flags) {
      const result = spawnSync(process.execPath, [
        worker, "--mode", "testnet", "--source", sourcePath, "--state", state, ...flags,
      ], { encoding: "utf8", timeout: 90000 });
      if (result.error) throw result.error;
      return result;
    }
    function inspect(fn) {
      const db = openLedger(ledgerPath);
      try { return fn(db); }
      finally { db.close(); }
    }
    function runAligned() {
      const result = run();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).status, "aligned");
    }
    const crashed = run("--crash-after-fill");
    if (process.platform === "win32") assert.equal(crashed.status, 1, crashed.stderr);
    else assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
    const intent = inspect(db => db.prepare("SELECT * FROM intents").get());
    assert.equal(intent.exchange_id, null);
    assert.equal(inspect(db => localPosition(db, symbol)), 0);
    let filled;
    for (let attempt = 0; attempt < 12; attempt++) {
      try { filled = await gate.fetchOrder(intent.client_id, symbol); }
      catch (error) { if (error.name !== "OrderNotFound") throw error; }
      if (filled?.status === "closed") break;
      await sleep(1000);
    }
    assert.equal(filled?.filled, target, "Testnet must fill the whole order before restart");
    assert.equal((await gate.fetchPosition(symbol)).contracts, target);
    runAligned();
    runAligned();
    assert.equal(inspect(db => localPosition(db, symbol)), target);
    const closed = await gate.fetchClosedOrders(symbol, bar - 60000, 100);
    assert.deepEqual(closed.filter(order => order.clientOrderId === intent.client_id).map(order => order.id), [filled.id]);
    assert.equal((await gate.fetchPosition(symbol)).contracts, target);
    console.log("PASS Testnet fill survived process restart without a duplicate order");

    source.prepare("INSERT INTO btc15_decisions VALUES(?,?,?)").run(bar + 1, 0, bid);
    runAligned();
    assert.equal((await gate.fetchPosition(symbol)).contracts, 0);
    const restingBid = (await gate.fetchOrderBook(symbol, 5)).bids[0]?.[0];
    assert(restingBid > 0, "Missing testnet bid before cancellation test");
    const limitPrice = Number(gate.priceToPrecision(symbol, restingBid * 0.99));
    const resting = openLedger(ledgerPath);
    try {
      assert.equal(await executeTarget(resting, gate, {
        strategy: "btc15", symbol, target, bar: bar + 2,
      }, { limitPrice }), "pending");
    } finally {
      resting.close();
    }
    const canceled = run("--cancel-pending");
    assert.equal(canceled.status, 0, canceled.stderr);
    assert.equal(JSON.parse(canceled.stdout).status, "terminal-order-reconciled");
    const cancelIntent = inspect(db => db.prepare("SELECT exchange_id FROM intents WHERE bar=?").get(bar + 2));
    const canceledOrder = await gate.fetchOrder(cancelIntent.exchange_id, symbol);
    assert.equal(canceledOrder.status, "canceled");
    assert.equal(canceledOrder.filled, 0);
    await gate.verifyNoOpenOrders(symbol);
    assert.equal((await gate.fetchPosition(symbol)).contracts, 0);
    assert.equal(inspect(db => localPosition(db, symbol)), 0);
    console.log("PASS Testnet cancellation reconciled without leaving an open order or position");
  } finally {
    source.close();
  }
} finally {
  await gate.close();
}
