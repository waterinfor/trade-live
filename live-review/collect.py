import re
import datetime as dt
import hashlib
import hmac
import json
import os
import sqlite3
import subprocess
import time
import urllib.parse
import urllib.request
import http.client
import ipaddress
from pathlib import Path

os.umask(0o077)
HOME = Path.home() / "gate-io"
BASE = Path(__file__).resolve().parent
DATA = HOME / "moni-trade/data"
START = 1797001200  # first deployed BTC decision
SYMBOLS = {"BTC": "btc15", "ZEC": "zec1h"}
now = int(time.time())
db = sqlite3.connect(BASE / "live-analytics.sqlite")
db.row_factory = sqlite3.Row
db.executescript("""
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS snapshot(t INTEGER, name TEXT, data TEXT, PRIMARY KEY(t,name));
CREATE TABLE IF NOT EXISTS cash(id TEXT PRIMARY KEY,t INTEGER,coin TEXT,kind TEXT,amount TEXT,detail TEXT);
CREATE TABLE IF NOT EXISTS trade(coin TEXT,id TEXT,t REAL,bar INTEGER,leg TEXT,client TEXT,detail TEXT,PRIMARY KEY(coin,id));
CREATE TABLE IF NOT EXISTS candle(series TEXT,t INTEGER,o REAL,h REAL,l REAL,c REAL,v REAL,PRIMARY KEY(series,t));
CREATE TABLE IF NOT EXISTS decision(coin TEXT,bar INTEGER,version TEXT,data TEXT,PRIMARY KEY(coin,bar));
CREATE TABLE IF NOT EXISTS events(t INTEGER,source TEXT,message TEXT,UNIQUE(t,source,message));
CREATE TABLE IF NOT EXISTS cursor(name TEXT PRIMARY KEY,value INTEGER);
""")


def readonly(path):
    connection = sqlite3.connect(path.as_uri() + "?mode=ro")
    connection.row_factory = sqlite3.Row
    return connection


def event(source, message):
    db.execute("INSERT OR IGNORE INTO events VALUES(?,?,?)", (now, source, message))


def attempt(source, task, *args):
    try:
        with db:
            task(*args)
    except Exception as exc:
        with db:
            event(source, f"{type(exc).__name__} {getattr(exc, 'code', '')} {str(exc)[:120] if isinstance(exc, ValueError) else ''}")


class GateHTTPS(urllib.request.HTTPSHandler):
    def https_open(self, req):
        addr = str(ipaddress.IPv4Address((HOME / "source-ip").read_text().strip()))
        return self.do_open(http.client.HTTPSConnection, req, source_address=(addr, 0))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def gate(endpoint, **params):
    path = "/api/v4/futures/usdt/" + endpoint
    query = urllib.parse.urlencode(params)
    headers = {"X-Gate-Size-Decimal": "1"}
    if endpoint not in ("tickers", "candlesticks"):
        from gate_credentials import credentials
        key, secret = credentials()
        ts = str(int(time.time()))
        payload = "\n".join(["GET", path, query, hashlib.sha512(b"").hexdigest(), ts])
        headers.update(KEY=key, Timestamp=ts, SIGN=hmac.new(secret.encode(), payload.encode(), hashlib.sha512).hexdigest())
    request = urllib.request.Request("https://api.gateio.ws" + path + "?" + query, headers=headers)
    with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect(), GateHTTPS()).open(request, timeout=6) as response:
        return json.load(response)


def cursor(key, default):
    row = db.execute("SELECT value FROM cursor WHERE name=?", (key,)).fetchone()
    return row[0] if row else default


def advance(key, value):
    db.execute("INSERT OR REPLACE INTO cursor VALUES(?,?)", (key, value))


def record(name, data):
    db.execute("INSERT OR REPLACE INTO snapshot VALUES(?,?,?)", (now, name, json.dumps(data)))


def account():
    data = gate("accounts")
    for coin in SYMBOLS:
        ledger = readonly(HOME / (coin.lower() + "-live/execution.sqlite"))
        if str(ledger.execute("SELECT account_id FROM gate_account").fetchone()[0]) != str(data["user"]):
            raise ValueError("account mismatch")
    data.pop("user")
    record("account", data)


def positions():
    rows = gate("positions", holding="true")
    for coin in SYMBOLS:
        held = [r for r in rows if r["contract"] == coin + "_USDT" and float(r["size"])]
        for row in held:
            row.pop("user", None)
        record(coin, held)
        ledger = readonly(HOME / (coin.lower() + "-live/execution.sqlite"))
        expected = ledger.execute("SELECT coalesce(sum(signed_contracts),0) FROM fills").fetchone()[0]
        if len(held) > 1 or sum(float(r["size"]) for r in held) != expected:
            event(coin, "position differs from ledger, check in-flight orders")


def flows():
    start = max(START, cursor("cash", START) - 300)
    stop = min(now, start + 86400)
    offset = 0
    while True:
        rows = gate("account_book", **{"from": start, "to": stop, "limit": 100, "offset": offset})
        for r in rows:
            db.execute("INSERT OR IGNORE INTO cash VALUES(?,?,?,?,?,?)",
                       (str(r["id"]), r["time"], r.get("contract", "").split("_")[0],
                        r["type"], r["change"], json.dumps(r)))
        if len(rows) < 100:
            break
        offset += len(rows)
        if offset >= 10000:
            raise ValueError("cash page limit")
    advance("cash", stop)


def candles(series):
    end = now // 60 * 60
    start = cursor(series, START)
    if start >= end:
        return
    stop = min(end, start + 1500 * 60)
    rows = gate("candlesticks", contract=series, interval="1m", **{"from": start, "to": stop - 1})
    times = set()
    for r in rows:
        t = int(r["t"])
        if start <= t < stop:
            times.add(t)
            db.execute("INSERT OR REPLACE INTO candle VALUES(?,?,?,?,?,?,?)",
                       (series, t, r["o"], r["h"], r["l"], r["c"], r.get("v")))
    missing = sorted(set(range(start, stop, 60)) - times)
    if missing:
        event(series, f"missing {len(missing)} minutes from {missing[0]}")
    advance(series, missing[0] if missing else stop)


def sync(coin, strategy):
    folder = HOME / (coin.lower() + "-live")
    ledger = readonly(folder / "execution.sqlite")
    source = readonly(folder / "signals.sqlite")
    files = [HOME / "moni-trade/demos" / name for name in
             (strategy + "-paper.mjs", "futures-optimizer.mjs")]
    code = folder / "btc15-dual-5lots" if coin == "BTC" else folder
    files.extend(code / name for name in (coin.lower()+"-run.mjs", coin.lower()+"-dual.mjs", "ledger.mjs", "gate-remote.mjs"))
    files.append(BASE / "observe.mjs")
    resident = HOME.parent / "resident"
    if (resident / "live.mjs").is_file():
        files = [p for p in files if p.name not in (coin.lower()+"-run.mjs", "observe.mjs")]
        files.extend(resident / name for name in ("live.mjs", "schedule.mjs", "signal.mjs"))
        files.append(HOME.parent / "live-review/observe.mjs")
        if coin == "BTC" and (resident / "btc-handoff.mjs").is_file():
            files.append(resident / "btc-handoff.mjs")
    archive = {p.name: p.read_text() for p in files}
    version = hashlib.sha256(json.dumps(archive).encode()).hexdigest()
    path = BASE / (version + ".json")
    if not path.exists():
        path.with_suffix(".tmp").write_text(json.dumps(archive))
        path.with_suffix(".tmp").replace(path)
    last = cursor(strategy, 0)
    for row in source.execute(f"SELECT * FROM {strategy}_decisions WHERE bar_time>? ORDER BY bar_time", (last,)):
        db.execute("INSERT OR IGNORE INTO decision VALUES(?,?,?,?)",
                   (coin, row["bar_time"], version if last else "pre-collection", json.dumps(dict(row))))
        advance(strategy, row["bar_time"])
    step = 900 if coin == "BTC" else 3600
    if coin == "BTC" and source.execute("SELECT 1 FROM sqlite_master WHERE name='btc8h_plan'").fetchone():
        switched = source.execute("SELECT seed FROM btc8h_plan WHERE activated_at IS NOT NULL").fetchone()
        if switched:
            # Keep 15m history, and never replay the synthetic flat anchor as a trade.
            strategy, step = "btc8h", 28800
            last = max(cursor(strategy, 0), switched[0])
            for row in source.execute("SELECT * FROM btc8h_decisions WHERE bar_time>? ORDER BY bar_time", (last,)):
                db.execute("INSERT OR IGNORE INTO decision VALUES(?,?,?,?)",
                           ("BTC8H", row["bar_time"], version, json.dumps(dict(row))))
                last = row["bar_time"]
            advance(strategy, last)
    if now - cursor(strategy, 0)/1000 > 2*step + 75:
        event(coin, "stale signal")
    for row in ledger.execute("SELECT * FROM intents WHERE status!='done'"):
        event(coin, row["client_id"] + " " + row["status"])
    known = {r[0] for r in db.execute("SELECT id FROM trade WHERE coin=?", (coin,))}
    fills = ledger.execute("SELECT * FROM fills JOIN intents USING(client_id)")
    orders = {}
    for fill in fills:
        if fill["trade_id"] in known:
            continue
        order = fill["exchange_id"]
        if order not in orders:
            orders[order] = gate("my_trades", contract=coin+"_USDT", order=order, limit=1000)
        match = next((x for x in orders[order] if str(x["id"]) == fill["trade_id"] and str(x["order_id"]) == order), None)
        if not match:
            event(coin, "missing exchange fill " + fill["trade_id"])
            continue
        match.pop("user", None)
        if abs(float(match["fee"]) - fill["fee_usdt"]) > 1e-9:
            event(coin, "fee differs " + fill["trade_id"])
        db.execute("INSERT INTO trade VALUES(?,?,?,?,?,?,?)",
                   (coin, fill["trade_id"], match["create_time"], fill["bar"], fill["leg"],
                    fill["client_id"], json.dumps(match)))
    log = folder / "worker.log"
    if now-log.stat().st_mtime > 150:
        event(coin, "worker log stale")
    with log.open("rb") as stream:
        offset = cursor(str(log), 0)
        stream.seek(offset if offset <= log.stat().st_size else 0)
        for line in stream:
            error = re.search(rb"^(\w*Error|RequestTimeout|NetworkError): (.*)", line)
            if error:
                reason = error[2].decode(errors="replace")
                message = reason if reason.startswith(("Gate has", "Waiting for", "Unexplained", "Incomplete", "execution telemetry")) else error[1].decode()
                event(coin, ("historical " if not offset else "") + message[:120] + " #" + str(stream.tell()))
        advance(str(log), stream.tell())


def replay():
    subprocess.run([HOME/"moni-trade/bin/node", BASE/"replay.mjs"], check=True, timeout=12)
    for coin, bar in db.execute("""SELECT d.coin,d.bar FROM decision d LEFT JOIN indicators i
            ON i.coin=d.coin AND i.bar=d.bar WHERE i.data IS NULL OR json_extract(i.data,'$.matches')=0
            ORDER BY d.bar DESC LIMIT 5"""):
        event(coin, "check signal replay " + str(bar))


def health():
    latest = DATA / "latest.log"
    if now-latest.stat().st_mtime > 150:
        event("signals", "signal task stale")
    for strategy in re.findall(r"(btc15|zec1h|eth1h|sol1h|xrp1h) failed",latest.read_text()):
        event(strategy, "signal task failed")
    yesterday = dt.date.today()-dt.timedelta(days=1)
    if (BASE/"backup").stat().st_mtime < now-90000:
        event("backup", "check daily backup " + str(yesterday))
    for coin in SYMBOLS:
        rows = db.execute("""SELECT id FROM trade WHERE coin=? AND t<? AND NOT EXISTS
            (SELECT 1 FROM cash WHERE cash.coin=trade.coin AND kind='fee'
            AND json_extract(cash.detail,'$.trade_id')=trade.id)""", (coin, now-120))
        for row in rows:
            event(coin, "fee record unavailable "+row[0])


if __name__ == "__main__":
    attempt("health", health)
    previous = db.execute("SELECT max(t) FROM snapshot WHERE name='account'").fetchone()[0]
    if previous and now - previous > 100:
        event("account", f"snapshot gap {now-previous}s")
    attempt("account", account)
    if not db.execute("SELECT 1 FROM snapshot WHERE t=? AND name='account'", (now,)).fetchone():
        raise SystemExit(0)
    attempt("positions", positions)
    attempt("cash", flows)
    for coin, strategy in SYMBOLS.items():
        attempt(coin, sync, coin, strategy)
        contract = coin + "_USDT"
        attempt(coin+" quote", lambda: record(coin+" quote", gate("tickers", contract=contract)[0]))
        for series in ("mark_" + contract, contract):
            attempt(series, candles, series)
    attempt("replay", replay)
    db.close()
