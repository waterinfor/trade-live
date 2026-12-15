import { cleanQuantity, validLots } from "./contracts.mjs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

export function openLedger(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS intents(
      client_id TEXT PRIMARY KEY, strategy TEXT NOT NULL, symbol TEXT NOT NULL,
      bar INTEGER NOT NULL, leg TEXT NOT NULL, delta REAL NOT NULL CHECK(delta!=0),
      before_qty REAL NOT NULL, exchange_id TEXT, status TEXT NOT NULL DEFAULT 'pending',
      UNIQUE(strategy,bar,leg));
    CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON intents(symbol) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS fills(
      symbol TEXT NOT NULL, trade_id TEXT NOT NULL, client_id TEXT NOT NULL REFERENCES intents(client_id),
      signed_contracts REAL NOT NULL, price REAL NOT NULL, fee_usdt REAL NOT NULL,
      PRIMARY KEY(symbol,trade_id));
    CREATE TABLE IF NOT EXISTS checkpoints(strategy TEXT PRIMARY KEY,bar INTEGER NOT NULL);`);
  return db;
}

function atomic(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function bindGateAccount(db, mode, accountId) {
  atomic(db, () => {
    db.exec("CREATE TABLE IF NOT EXISTS gate_account(id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, account_id TEXT NOT NULL)");
    const previous = db.prepare("SELECT mode, account_id FROM gate_account WHERE id=1").get();
    if (!previous) {
      if (db.prepare("SELECT 1 FROM intents LIMIT 1").get()) throw Error("Cannot bind an existing unverified ledger");
      db.prepare("INSERT INTO gate_account VALUES(1,?,?)").run(mode, accountId);
    } else if (previous.mode !== mode || previous.account_id !== accountId) {
      throw Error("Gate account or network differs from the execution ledger");
    }
  });
}

export function localPosition(db, symbol) {
  return db
    .prepare(
      "SELECT round(coalesce(sum(signed_contracts),0),8) AS qty FROM fills WHERE symbol=?",
    )
    .get(symbol).qty;
}

const pending = (db, symbol) =>
  db
    .prepare("SELECT * FROM intents WHERE symbol=? AND status='pending'")
    .get(symbol);

async function findOrder(venue, intent) {
  const order = await venue.fetchOrder(
    intent.exchange_id ?? intent.client_id,
    intent.symbol,
  );
  if (
    !order.id ||
    order.clientOrderId !== intent.client_id ||
    order.symbol !== intent.symbol ||
    order.side !== (intent.delta > 0 ? "buy" : "sell") ||
    order.amount !== Math.abs(intent.delta) ||
    (order.reduceOnly ?? false) !== (intent.leg === "reduce")
  ) {
    throw Error("Exchange order does not match durable intent");
  }
  return order;
}

const terminalOrder = order => ["closed", "canceled", "expired", "rejected"].includes(order.status);

async function reconcile(db, venue, intent, { allowIncomplete = false } = {}) {
  // An unacknowledged create is ambiguous. Lookup only, even on timeout/404.
  const order = await findOrder(venue, intent);
  // Only overlap reads after verifying the exchange order against the durable intent.
  const [trades, position] = await Promise.all([
    venue.fetchOrderFills
      ? venue.fetchOrderFills(order, intent.symbol)
      : venue.fetchMyTrades(intent.symbol, undefined, 1000, { order_id: order.id }),
    venue.fetchPosition(intent.symbol),
  ]);
  const unique = new Map();
  for (const t of trades.filter((t) => t.order === order.id)) {
    if (
      !t.id ||
      t.symbol !== intent.symbol ||
      t.side !== order.side ||
      !validLots(t.amount, venue.market(intent.symbol).precision.amount) ||
      t.amount <= 0 ||
      !(Number.isFinite(t.price) && t.price > 0) ||
      t.fee?.currency !== "USDT" ||
      !Number.isFinite(t.fee.cost)
    ) {
      throw Error("Incomplete exchange fill; retry reconciliation");
    }
    unique.set(t.id, t);
  }
  const total = cleanQuantity([...unique.values()].reduce((sum, t) => sum + t.amount, 0));
  if (total !== order.filled || total > Math.abs(intent.delta))
    throw Error("Order and trade history disagree; retry reconciliation");
  const actual = signedPosition(position, venue.market(intent.symbol).precision.amount);
  if (actual !== cleanQuantity(intent.before_qty + Math.sign(intent.delta) * total))
    throw Error("Position and fills disagree; retry reconciliation");
  const terminal = terminalOrder(order);
  const incomplete = terminal && total !== Math.abs(intent.delta);
  atomic(db, () => {
    const current = pending(db, intent.symbol);
    if (current?.client_id !== intent.client_id) return;
    const insert = db.prepare(
      "INSERT INTO fills VALUES(?,?,?,?,?,?) ON CONFLICT(symbol,trade_id) DO NOTHING",
    );
    for (const t of unique.values())
      insert.run(
        intent.symbol,
        t.id,
        intent.client_id,
        Math.sign(intent.delta) * t.amount,
        t.price,
        t.fee.cost,
      );
    if (localPosition(db, intent.symbol) !== actual)
      throw Error("Local ledger and exchange position disagree");
    const status = terminal
      ? total === Math.abs(intent.delta)
        ? "done"
        : "incomplete"
      : "pending";
    db.prepare(
      "UPDATE intents SET exchange_id=?,status=? WHERE client_id=?",
    ).run(order.id, status, intent.client_id);
  });
  if (incomplete && !allowIncomplete)
    throw Error("Terminal order partially filled; review residual position");
  return terminal;
}

export async function cancelPending(db, venue, symbol) {
  const intent = pending(db, symbol);
  if (!intent) return "no-pending-order";
  const order = await findOrder(venue, intent);
  // Record the exchange ID before cancel. Gate's lookup by client ID can
  // expire for a canceled zero-fill order.
  db.prepare("UPDATE intents SET exchange_id=? WHERE client_id=? AND exchange_id IS NULL").run(order.id, intent.client_id);
  intent.exchange_id = order.id;
  if (!terminalOrder(order)) {
    try { await venue.cancelOrder(order.id, symbol); }
    catch (error) {
      if (!terminalOrder(await findOrder(venue, intent))) throw error;
    }
  }
  return await reconcile(db, venue, intent, { allowIncomplete: true })
    ? "terminal-order-reconciled" : "cancel-pending";
}

function signedPosition(p, step) {
  if (
    !validLots(p.contracts, step) ||
    p.contracts < 0 ||
    (p.contracts && !["long", "short"].includes(p.side))
  )
    throw Error("Invalid one-way futures position");
  return p.side === "short" ? -p.contracts : p.contracts;
}

export async function executeTarget(
  db,
  venue,
  signal,
  { afterExchangeCommit, limitPrice } = {},
) {
  const { strategy, symbol, bar, target } = signal;
  for (;;) {
    const existing = pending(db, symbol);
    if (existing) {
      if (!(await reconcile(db, venue, existing))) return "pending";
      continue;
    }
    const [snapshot] = await Promise.all([
      venue.fetchPosition(symbol),
      venue.verifyNoOpenOrders?.(symbol),
    ]);
    const position = signedPosition(snapshot, venue.market(symbol).precision.amount);
    const action = atomic(db, () => {
      if (pending(db, symbol)) return { retry: true };
      const last = db
        .prepare("SELECT bar FROM checkpoints WHERE strategy=?")
        .get(strategy);
      const newestIntent = db
        .prepare("SELECT max(bar) AS bar FROM intents WHERE strategy=?")
        .get(strategy);
      if (
        (last && last.bar > bar) ||
        (newestIntent.bar !== null && newestIntent.bar > bar)
      )
        return { status: "superseded" };
      if (
        db
          .prepare(
            "SELECT 1 FROM intents WHERE symbol=? AND status='incomplete' LIMIT 1",
          )
          .get(symbol)
      ) {
        throw Error("Incomplete terminal order requires review");
      }
      if (position !== localPosition(db, symbol))
        throw Error("Unexplained venue position; order withheld");
      if (position === target) {
        db.prepare("INSERT OR REPLACE INTO checkpoints VALUES(?,?)").run(
          strategy,
          bar,
        );
        return { status: "aligned" };
      }
      const reduce =
        position !== 0 &&
        (Math.sign(position) !== Math.sign(target) ||
          Math.abs(target) < Math.abs(position));
      const next =
        reduce && Math.sign(position) !== Math.sign(target) ? 0 : target;
      const delta = cleanQuantity(next - position),
        leg = reduce ? "reduce" : "open";
      venue.verifyOrderSize?.(symbol, Math.abs(delta));
      const clientId =
        "t-" +
        createHash("sha256")
          .update([strategy, symbol, bar, leg].join("|"))
          .digest("hex")
          .slice(0, 24);
      db.prepare(
        "INSERT INTO intents(client_id,strategy,symbol,bar,leg,delta,before_qty) VALUES(?,?,?,?,?,?,?)",
      ).run(clientId, strategy, symbol, bar, leg, delta, position);
      return { clientId, delta, reduce };
    });
    if (action.retry) continue;
    if (action.status) return action.status;
    const sent = await venue.createOrder(
      symbol,
      limitPrice === undefined ? "market" : "limit",
      action.delta > 0 ? "buy" : "sell",
      Math.abs(action.delta),
      limitPrice,
      { clientOrderId: action.clientId, reduceOnly: action.reduce,
        ...(limitPrice === undefined ? {} : { postOnly: true }) },
    );
    afterExchangeCommit?.();
    // The durable client id also permits recovery when the acknowledgement never arrives.
    db.prepare(
      "UPDATE intents SET exchange_id=? WHERE client_id=? AND exchange_id IS NULL",
    ).run(sent.id, action.clientId);
  }
}
