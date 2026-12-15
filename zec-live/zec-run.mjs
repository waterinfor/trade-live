import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { openLedger, bindGateAccount, executeTarget } from "./ledger.mjs";
import { ZecDualGate, orderContracts, symbol } from "./zec-dual.mjs";

process.umask(0o077);
const root = join(homedir(),"gate-io");
await import(join(root,"moni-trade/execution/gate-network.mjs"));
const dir = join(root,"zec-live");
const mode = process.argv[2];
if (!["--check","--execute"].includes(mode)) throw Error("Choose --check or --execute");
const keys = JSON.parse(execFileSync("python3",[join(root,"live-review/gate_credentials.py")],
  {encoding:"utf8",timeout:5000,stdio:["ignore","pipe","ignore"]}));
const venue = new ZecDualGate("live",keys);
const source = new DatabaseSync(join(root,"moni-trade/data/signals.sqlite"),{readOnly:true});
let ledger, feed;
try {
  const reviewHooks = await import(join(root,"live-review/observe.mjs")).catch(() => null);
  if (mode === "--execute") feed = reviewHooks?.startBook?.(symbol);
  // The dual account endpoint takes only settle, independent of market metadata.
  const [, account] = await Promise.all([venue.loadMarkets(), venue.accountId()]);
  const statement = source.prepare("SELECT bar_time,position_zec FROM zec1h_decisions ORDER BY bar_time DESC LIMIT 1");
  const row = reviewHooks && mode === "--execute"
    ? await reviewHooks.readSignal(statement, 3600000)
    : statement.get();
  if (!row || !Number.isFinite(row.position_zec)) throw Error("No valid ZEC strategy signal");
  venue.checkFresh = () => {
    const step = 3600000;
    if (row.bar_time !== Math.floor(Date.now()/step)*step-step) throw Error("Waiting for current closed ZEC bar");
  };
  venue.verifyOrderSize(symbol,orderContracts);
  const target = Math.sign(row.position_zec) * orderContracts;
  if (mode === "--check") {
    const position = await venue.fetchPosition(symbol);
    await venue.verifyNoOpenOrders(symbol);
    console.log(JSON.stringify({mode:"check",symbol,orderContracts,bar:row.bar_time,target,position}));
  } else {
    ledger = openLedger(join(dir,"execution.sqlite"));
    bindGateAccount(ledger,"live-zec-dual",account);
    reviewHooks?.observe(venue, symbol, row.bar_time, target, feed);
    const status = await executeTarget(ledger,venue,{strategy:"zec1h-dual",symbol,bar:row.bar_time,target});
    console.log(JSON.stringify({mode:"live",symbol,orderContracts,bar:row.bar_time,target,status}));
  }
} finally {
  feed?.close();
  ledger?.close();
  source.close();
  await venue.close();
}
