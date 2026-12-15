import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const state = process.argv[2] ?? "data";
const ledger = new DatabaseSync(join(state, "execution.sqlite"), {readOnly:true});
const venue = new DatabaseSync(join(state, "paper-gate.sqlite"), {readOnly:true});
try {
  const rows = ledger.prepare("SELECT strategy, bar FROM checkpoints ORDER BY strategy").all();
  console.table(rows.map(({strategy, bar}) => {
    const base = strategy.replace(/[0-9].*$/, "").toUpperCase();
    const symbol = base + "/USDT:USDT";
    const fills = ledger.prepare("SELECT count(*) fills, round(coalesce(sum(signed_contracts),0),8) contracts FROM fills WHERE symbol=?").get(symbol);
    const exchange = venue.prepare("SELECT count(*) orders, round(coalesce(sum(size),0),8) venueContracts FROM orders WHERE contract=?").get(base + "_USDT");
    const {pending} = ledger.prepare("SELECT count(*) pending FROM intents WHERE symbol=? AND status!='done'").get(symbol);
    return {strategy, barUTC:new Date(bar).toISOString(), ...fills, ...exchange, pending};
  }));
  console.table(venue.prepare("SELECT datetime(time,'unixepoch') AS timeUTC, contract, size AS signedContracts, round(px,6) AS price, round(fee,6) AS feeUSDT FROM orders ORDER BY id DESC LIMIT 10").all());
} finally {
  ledger.close();
  venue.close();
}
