import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { readSignal } from "./signals.mjs";
import { RemoteGate, gateOrigins } from "./gate-remote.mjs";
import { bindGateAccount, cancelPending, executeTarget, localPosition, openLedger } from "./ledger.mjs";

test("testnet aligns to contract sizes without increasing the strategy exposure", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE sol1h_decisions(bar_time INTEGER PRIMARY KEY, position_sol REAL, close REAL)");
    const write = db.prepare("INSERT INTO sol1h_decisions VALUES(?,?,60)");
    const venue = { market: () => ({ contractSize: 1, precision: { amount: 1 }, limits: { amount: { min: 1 } } }) };
    write.run(1, -0.8);
    assert.throws(() => readSignal(db, "sol1h", venue), /contract increments/);
    const flat = readSignal(db, "sol1h", venue, { roundTestnetSize: true });
    assert.equal(flat.target, 0);
    assert.equal(flat.requestedTarget, -0.8);
    write.run(2, -1.8);
    assert.equal(readSignal(db, "sol1h", venue, { roundTestnetSize: true }).target, -1);
    write.run(3, 1.8);
    assert.equal(readSignal(db, "sol1h", venue, { roundTestnetSize: true }).target, 1);
  } finally { db.close(); }
});

test("CCXT testnet transport recovers an unbooked fill, cancels a pending order and keeps its partial fill", async t => {
  const originalFetch = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), "gate-remote-test-"));
  const path = join(dir, "ledger.sqlite");
  const orders = [];
  const trades = [];
  let position = 0;
  let cancelCalls = 0;
  const symbol = "BTC/USDT:USDT";
  const credentials = { apiKey: "fixture-test-key", secret: "fixture-test-secret" };
  globalThis.fetch = async (url, options) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.origin, gateOrigins.testnet);
    assert.equal(options.redirect, "error");
    const path = endpoint.pathname.replace("/api/v4/futures/usdt", "");
    if (path === "/contracts") return Response.json([{
      name: "BTC_USDT", quanto_multiplier: "0.0001", order_price_round: "0.1",
      order_size_min: 1, order_size_max: 100, in_delisting: false,
    }]);
    if (path === "/accounts") return Response.json({ user: 123, currency: "USDT", in_dual_mode: false });
    if (path === "/positions/BTC_USDT" && !position)
      return Response.json({ label: "POSITION_EMPTY", message: "Position not found" }, { status: 404 });
    if (path === "/positions") return Response.json([]);
    if (path === "/positions/BTC_USDT")
      return Response.json({ contract: "BTC_USDT", mode: "single", size: String(position) });
    if (path === "/my_trades") {
      assert(endpoint.searchParams.has("order"));
      return Response.json(trades.filter(trade => trade.order_id === endpoint.searchParams.get("order")));
    }
    if (path === "/orders" && options.method === "GET") {
      assert.equal(endpoint.searchParams.get("status"), "open");
      return Response.json(orders.filter(order => order.status === "open"));
    }
    if (path === "/orders" && options.method === "POST") {
      const req = JSON.parse(options.body);
      const size = Number(req.size);
      const filled = req.tif === "poc" ? Math.sign(size) : size;
      const order = {
        id: String(100 + orders.length), contract: req.contract, size: req.size,
        text: req.text, left: String(size - filled), price: req.price, fill_price: "40000",
        status: req.tif === "poc" ? "open" : "finished", finish_as: req.tif === "poc" ? undefined : "filled",
        tif: req.tif, is_reduce_only: !!req.reduce_only,
      };
      orders.push(order);
      trades.push({ id: String(trades.length + 1), order_id: order.id, contract: req.contract,
        size: String(filled), price: "40000", fee: "0.01", create_time: 1700000000 });
      position += filled;
      return Response.json(order);
    }
    if (path.startsWith("/orders/")) {
      const ref = path.split("/").at(-1);
      const order = orders.find(order => order.id === ref || order.text === ref);
      assert(order, "unknown order lookup");
      if (options.method === "DELETE") {
        assert.equal(ref, order.id);
        cancelCalls++;
        order.status = "finished";
        order.finish_as = "cancelled";
      }
      return Response.json(order);
    }
    assert.fail("Unexpected test endpoint " + path);
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const first = new RemoteGate("testnet", credentials);
  const ledger = openLedger(path);
  await first.loadMarkets();
  bindGateAccount(ledger, "testnet", await first.accountId());
  assert.throws(() => first.fetchImplementation("https://api.gateio.ws/api/v4/futures/usdt/accounts"), /Unexpected Gate/);
  const initial = { strategy: "btc15", symbol, bar: 1, target: 1 };
  await assert.rejects(executeTarget(ledger, first, initial, {
    afterExchangeCommit() { throw Error("interrupted before booking"); },
  }), /interrupted before booking/);
  assert.equal(localPosition(ledger, symbol), 0);
  assert.equal(position, 1);
  ledger.close();
  await first.close();
  const gate = new RemoteGate("testnet", credentials);
  const reopened = openLedger(path);
  t.after(async () => { reopened.close(); await gate.close(); });
  await gate.loadMarkets();
  bindGateAccount(reopened, "testnet", await gate.accountId());
  assert.throws(() => bindGateAccount(reopened, "testnet", "124"), /differs/);
  assert.equal(await executeTarget(reopened, gate, initial), "aligned");
  assert.equal(await executeTarget(reopened, gate, initial), "aligned");
  assert.equal(orders.length, 1);
  assert.equal(localPosition(reopened, symbol), 1);
  const next = { ...initial, bar: 2, target: 3 };
  assert.equal(await executeTarget(reopened, gate, next, { limitPrice: 39000 }), "pending");
  assert.equal(await cancelPending(reopened, gate, symbol), "terminal-order-reconciled");
  assert.equal(cancelCalls, 1);
  assert.equal(localPosition(reopened, symbol), 2);
  assert.equal(position, 2);
  await assert.rejects(executeTarget(reopened, gate, next), /requires review/);
  assert.equal(orders.length, 2);
});
