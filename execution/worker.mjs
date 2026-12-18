import { DatabaseSync } from "node:sqlite";
import { resolve, join } from "node:path";
import { mkdirSync, realpathSync, existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { PaperGate } from "./paper-gate.mjs";
import { bindGateAccount, cancelPending, openLedger, executeTarget, localPosition } from "./ledger.mjs";
import { readSignal, strategySymbol } from "./signals.mjs";
import { connectGate } from "./gate-remote.mjs";

const { values } = parseArgs({
  options: {
    source: { type: "string" },
    strategy: { type: "string", default: "btc15" },
    state: { type: "string" },
    mode: { type: "string", default: "paper" },
    "enable-live": { type: "boolean" },
    "cancel-pending": { type: "boolean" },
    watch: { type: "boolean" },
    "crash-after-fill": { type: "boolean" },
  },
});
const mode = values.mode;
if (!["paper", "testnet", "live"].includes(mode)) throw Error("Use --mode paper, testnet or live");
if (mode === "live" && (!values["enable-live"] || values["crash-after-fill"]))
  throw Error("Live execution requires --enable-live and disallows crash injection");
if (values["cancel-pending"] && (values.watch || mode === "paper"))
  throw Error("--cancel-pending is a one-shot command for testnet or live");
const cancel = values["cancel-pending"];
const symbol = strategySymbol(values.strategy);
if (!values.source && !cancel)
  throw Error(
    "Supply --source <trade-live.sqlite> and --strategy <strategy id>",
  );
const sourcePath = values.source && realpathSync(values.source);
if (["btc6h","btc8h"].includes(values.strategy) && mode !== "paper") throw Error(values.strategy + " is paper only");
const root = resolve(values.state ?? (mode === "paper" ? "data" : "data/" + mode));
const state = values.strategy === "btc6h" ? join(root, "btc6h") : root;
mkdirSync(state, { recursive: true });
const ledgerPath = join(state, mode === "paper" ? "execution.sqlite" : "execution-" + mode + ".sqlite"),
  venuePath = join(state, "paper-gate.sqlite");
for (const path of [ledgerPath, venuePath]) {
  if (
    sourcePath?.toLowerCase() ===
    (existsSync(path) ? realpathSync(path) : path).toLowerCase()
  )
    throw Error("Use separate source, execution and venue databases");
}
if (cancel && !existsSync(ledgerPath)) throw Error("No execution ledger found for cancellation");
const source = !cancel && new DatabaseSync(sourcePath, { readOnly: true });
if (source) source.exec("PRAGMA busy_timeout=5000");
let ledger;
let venue;
let previous;
let previousError;
try {
  venue = mode === "paper" ? new PaperGate(venuePath) : connectGate(mode);
  await venue.loadMarkets();
  let reloadAt = Date.now() + 300000;
  ledger = openLedger(ledgerPath);
  if (mode !== "paper") bindGateAccount(ledger, mode, await venue.accountId());
  do {
    try {
      if (mode === "testnet" && Date.now() >= reloadAt) {
        reloadAt = Date.now() + 300000;
        await venue.loadMarkets(true);
      }
      if (mode === "testnet" && !Object.hasOwn(venue.markets, symbol))
        throw Error("Gate testnet contract unavailable: " + symbol);
      const signal = cancel ? { strategy: values.strategy, symbol } :
        readSignal(source, values.strategy, venue, { roundTestnetSize: mode === "testnet" });
      if (mode === "paper") venue.reference = signal.reference;
      let status;
      if (cancel) {
        status = await cancelPending(ledger, venue, symbol);
      } else {
        status = await executeTarget(ledger, venue, signal, {
          afterExchangeCommit: () => {
            if (values["crash-after-fill"]) process.kill(process.pid, "SIGKILL");
          },
        });
      }
      const message = JSON.stringify({
          mode,
          ...signal,
          status,
          localContracts: localPosition(ledger, signal.symbol),
        });
      if (message !== previous) console.log(message);
      previous = message;
      previousError = undefined;
    } catch (e) {
      if (!values.watch) throw e;
      if (e.message !== previousError) console.error(new Date().toISOString(), e.message);
      previousError = e.message;
    }
    if (values.watch) await sleep(15000);
  } while (values.watch);
} finally {
  if (source) source.close();
  ledger?.close();
  venue?.book?.close();
  await venue?.close();
}
