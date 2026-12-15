import {paperFeeRate, paperSlippage} from "../demos/paper-settings.mjs";
import { validLots } from "./contracts.mjs";
import { gate, OrderNotFound } from "ccxt";
import { DatabaseSync } from "node:sqlite";

// Real CCXT Gate request builders and response parsers, with only the transport simulated.
// No API credentials and no HTTP fallback. This database belongs to the simulated venue.
export class PaperGate extends gate {
  constructor(path) {
    super({ enableRateLimit: false, options: { defaultType: "swap" } });
    this.book = new DatabaseSync(path);
    this.book
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS submissions(seq INTEGER PRIMARY KEY, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, text TEXT UNIQUE NOT NULL,contract TEXT NOT NULL,
        size REAL NOT NULL,px REAL NOT NULL,fee REAL NOT NULL,time INTEGER NOT NULL,reduce_only INTEGER NOT NULL);`);
    this.setMarkets(
      [
        ["BTC", 0.0001, 1, 0.1], ["ZEC", 0.01, 1, 0.01],
        ["ETH", 0.01, 0.1, 0.01], ["SOL", 1, 0.1, 0.01], ["XRP", 10, 0.1, 0.0001],
      ].map(([base, contractSize, step, tick]) => ({
        id: base + "_USDT",
        symbol: base + "/USDT:USDT",
        base,
        quote: "USDT",
        settle: "USDT",
        baseId: base,
        quoteId: "USDT",
        settleId: "usdt",
        type: "swap",
        swap: true,
        contract: true,
        linear: true,
        inverse: false,
        spot: false,
        option: false,
        future: false,
        active: true,
        contractSize,
        precision: { amount: step, price: tick },
        limits: { amount: { min: step } },
        info: { enable_decimal: step < 1, taker_fee_rate: String(paperFeeRate) },
      })),
    );
  }

  async fetch() {
    throw Error("HTTP disabled in paper execution");
  }

  quantity(contract) {
    return this.book
      .prepare("SELECT round(coalesce(sum(size),0),8) n FROM orders WHERE contract=?")
      .get(contract).n;
  }

  orderResponse(o) {
    return {
      id: String(o.id),
      contract: o.contract,
      text: o.text,
      size: o.size,
      left: 0,
      price: "0",
      tif: "ioc",
      fill_price: String(o.px),
      create_time: o.time,
      finish_time: o.time,
      status: "finished",
      finish_as: "filled",
      is_reduce_only: !!o.reduce_only,
    };
  }

  async privateFuturesPostSettleOrders(req) {
    const market = this.market(req.contract);
    this.book.prepare("INSERT INTO submissions(text) VALUES(?)").run(req.text);
    this.book.exec("BEGIN IMMEDIATE");
    try {
      const size = Number(req.size),
        held = this.quantity(req.contract);
      if (
        !validLots(size, market.precision.amount) ||
        !size ||
        req.price !== "0" ||
        req.tif !== "ioc" ||
        !req.text.startsWith("t-")
      )
        throw Error("Invalid paper market IOC");
      if (
        req.reduce_only &&
        (Math.sign(size) === Math.sign(held) || Math.abs(size) > Math.abs(held))
      )
        throw Error("Invalid reduce-only leg");
      const px = this.reference * (1 + Math.sign(size) * paperSlippage);
      if (!Number.isFinite(px) || px <= 0)
        throw Error("Missing paper reference price");
      const fee = Math.abs(size) * market.contractSize * px * paperFeeRate;
      const o = this.book
        .prepare(
          "INSERT INTO orders(text,contract,size,px,fee,time,reduce_only) VALUES(?,?,?,?,?,?,?) RETURNING *",
        )
        .get(
          req.text,
          req.contract,
          size,
          px,
          fee,
          Math.floor(Date.now() / 1000),
          Number(!!req.reduce_only),
        );
      this.book.exec("COMMIT");
      return this.orderResponse(o);
    } catch (e) {
      this.book.exec("ROLLBACK");
      throw e;
    }
  }

  async privateFuturesGetSettleOrdersOrderId(req) {
    const ref = String(req.order_id);
    const row = this.book
      .prepare("SELECT * FROM orders WHERE text=? OR CAST(id AS TEXT)=?")
      .get(ref, ref);
    if (!row)
      throw new OrderNotFound("Order not visible; do not resubmit " + ref);
    return this.orderResponse(row);
  }

  async privateFuturesGetSettleMyTradesTimerange(req) {
    return this.book
      .prepare("SELECT * FROM orders WHERE contract=? AND id=?")
      .all(req.contract, req.order_id)
      .map((o) => ({
        id: String(o.id),
        order_id: String(o.id),
        contract: o.contract,
        size: o.size,
        price: String(o.px),
        create_time: o.time,
        fee: String(o.fee),
        fee_currency: "USDT",
        role: "taker",
      }));
  }

  async privateFuturesGetSettlePositionsContract(req) {
    return {
      contract: req.contract,
      size: this.quantity(req.contract),
      mode: "single",
      leverage: "1",
    };
  }
}
