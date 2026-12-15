import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const worker = fileURLToPath(new URL("worker.mjs", import.meta.url));
function harness() {
  const dir = mkdtempSync(join(tmpdir(), "trade-live-recovery-"));
  const source = join(dir, "source.sqlite");
  const signals = new DatabaseSync(source);
  signals.exec(
    "CREATE TABLE btc15_decisions(bar_time INTEGER PRIMARY KEY,position_btc REAL,close REAL); CREATE TABLE zec1h_decisions(bar_time INTEGER PRIMARY KEY,position_zec REAL,close REAL)",
  );
  const run = (strategy, ...flags) =>
    spawnSync(
      process.execPath,
      [
        worker,
        "--source",
        source,
        "--state",
        dir,
        "--strategy",
        strategy,
        ...flags,
      ],
      { encoding: "utf8", timeout: 30000 },
    );
  const inspect = (name, sql) => {
    const db = new DatabaseSync(join(dir, name + ".sqlite"), {
      readOnly: true,
    });
    try {
      return db.prepare(sql).get();
    } finally {
      db.close();
    }
  };
  return { signals, run, inspect, dir };
}
function ok(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}
test("filled at Gate, killed before SQLite booking, restarted twice and reversed reduce-only", () => {
  const { signals, run, inspect } = harness();
  signals.exec("INSERT INTO btc15_decisions VALUES(1000,0.001,47000)");
  const died = run("btc15", "--crash-after-fill");
  assert.notEqual(died.status, 0);
  assert.equal(
    inspect("paper-gate", "SELECT sum(size) n FROM orders").n,
    10,
    died.stderr,
  );
  assert.equal(inspect("execution", "SELECT count(*) n FROM fills").n, 0);
  const intent = inspect("execution", "SELECT status,exchange_id FROM intents");
  assert.equal(intent.status, "pending");
  assert.equal(intent.exchange_id, null);
  assert.equal(ok(run("btc15")).localContracts, 10);
  assert.equal(ok(run("btc15")).localContracts, 10);
  assert.equal(
    inspect("paper-gate", "SELECT count(*) n FROM submissions").n,
    1,
  );
  assert.equal(inspect("execution", "SELECT count(*) n FROM fills").n, 1);
  signals.exec("INSERT INTO btc15_decisions VALUES(2000,-0.001,46000)");
  assert.notEqual(run("btc15", "--crash-after-fill").status, 0);
  assert.equal(inspect("paper-gate", "SELECT sum(size) n FROM orders").n, 0);
  assert.equal(ok(run("btc15")).localContracts, -10);
  assert.equal(
    inspect("paper-gate", "SELECT count(*) n FROM submissions").n,
    3,
  );
  assert.equal(
    inspect("paper-gate", "SELECT count(*) n FROM orders WHERE reduce_only=1")
      .n,
    1,
  );
  signals.exec("INSERT INTO zec1h_decisions VALUES(3000,-0.06,750)");
  assert.equal(ok(run("zec1h")).localContracts, -6);
  assert.equal(ok(run("btc15")).localContracts, -10);
  signals.close();
});

test("lost acknowledgement and temporarily invisible order never causes a second submission", async () => {
  const { PaperGate } = await import("./paper-gate.mjs");
  const { openLedger, executeTarget, localPosition } = await import(
    "./ledger.mjs"
  );
  const { RequestTimeout, OrderNotFound } = await import("ccxt");
  const ledger = openLedger(":memory:");
  const venue = new PaperGate(":memory:");
  venue.reference = 45000;
  const signal = {
    strategy: "btc15",
    symbol: "BTC/USDT:USDT",
    bar: 1000,
    target: 10,
  };
  try {
    const post = venue.privateFuturesPostSettleOrders.bind(venue);
    venue.privateFuturesPostSettleOrders = async (req) => {
      await post(req);
      throw new RequestTimeout("Lost exchange response");
    };
    await assert.rejects(executeTarget(ledger, venue, signal), RequestTimeout);
    const query = venue.privateFuturesGetSettleOrdersOrderId.bind(venue);
    venue.privateFuturesGetSettleOrdersOrderId = async () => {
      throw new OrderNotFound("Delayed visibility");
    };
    await assert.rejects(executeTarget(ledger, venue, signal), OrderNotFound);
    assert.equal(localPosition(ledger, signal.symbol), 0);
    venue.privateFuturesGetSettleOrdersOrderId = query;
    assert.equal(await executeTarget(ledger, venue, signal), "aligned");
    assert.equal(localPosition(ledger, signal.symbol), 10);
    assert.equal(
      venue.book.prepare("SELECT count(*) n FROM submissions").get().n,
      1,
    );
  } finally {
    ledger.close();
    venue.book.close();
    await venue.close();
  }
});

test("fractional Gate contract fills survive a restart and reversal", () => {
  const { signals, run, inspect } = harness();
  signals.exec("CREATE TABLE sol1h_decisions(bar_time INTEGER PRIMARY KEY, position_sol REAL, close REAL); INSERT INTO sol1h_decisions VALUES(1000,0.7,60)");
  assert.notEqual(run("sol1h", "--crash-after-fill").status, 0);
  assert.equal(ok(run("sol1h")).localContracts, 0.7);
  signals.exec("INSERT INTO sol1h_decisions VALUES(2000,-0.8,59)");
  assert.equal(ok(run("sol1h")).localContracts, -0.8);
  assert.equal(ok(run("sol1h")).localContracts, -0.8);
  assert.equal(inspect("paper-gate","SELECT count(*) n FROM submissions").n, 3);
  signals.close();
});
