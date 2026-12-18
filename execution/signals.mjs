import { cleanQuantity, validLots } from "./contracts.mjs";
const sources = {
  btc6h: {
    table: "btc6h_decisions",
    column: "position_btc",
    symbol: "BTC/USDT:USDT",
  },
  btc8h: {table: "btc8h_decisions", column: "position_btc", symbol: "BTC/USDT:USDT"},
  btc15: {
    table: "btc15_decisions",
    column: "position_btc",
    symbol: "BTC/USDT:USDT",
  },
  zec1h: {
    table: "zec1h_decisions",
    column: "position_zec",
    symbol: "ZEC/USDT:USDT",
  },
};
for (const base of ["ETH", "SOL", "XRP"]) {
  const id = base.toLowerCase() + "1h";
  sources[id] = {table:id + "_decisions", column:"position_" + base.toLowerCase(), symbol:base + "/USDT:USDT"};
}
function strategySource(strategy) {
  const source = sources[strategy];
  if (!Object.hasOwn(sources, strategy)) throw Error("Unsupported strategy");
  return source;
}

export function strategySymbol(strategy) {
  return strategySource(strategy).symbol;
}

export function readSignal(db, strategy, venue, { roundTestnetSize = false } = {}) {
  const source = strategySource(strategy);
  const row = db
    .prepare(
      "SELECT bar_time,close," +
        source.column +
        " AS quantity FROM " +
        source.table +
        " ORDER BY bar_time DESC LIMIT 1",
    )
    .get();
  if (!row) throw Error("No trade-live decisions for " + strategy);
  const market = venue.market(source.symbol);
  const contracts = row.quantity / market.contractSize;
  const step = market.precision.amount;
  if (
    !Number.isFinite(contracts) || !(step > 0) ||
    !(row.close > 0) ||
    !Number.isSafeInteger(row.bar_time)
  ) {
    throw Error(
      "Invalid source decision or position not representable in contract increments",
    );
  }
  const requestedTarget = cleanQuantity(contracts);
  let target = requestedTarget;
  if (roundTestnetSize) {
    if (!validLots(contracts, step)) target = cleanQuantity(Math.trunc(contracts / step) * step);
    if (Math.abs(target) < market.limits.amount.min) target = 0;
  } else if (!validLots(contracts, step)) {
    throw Error("Position not representable in contract increments");
  }
  return {
    strategy,
    symbol: source.symbol,
    bar: row.bar_time,
    target,
    ...(target === requestedTarget ? {} : { requestedTarget }),
    reference: row.close,
  };
}
