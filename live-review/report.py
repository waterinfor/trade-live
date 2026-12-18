import datetime as dt
import json
import os
import sqlite3
import statistics
from collections import defaultdict
from pathlib import Path

os.umask(0o077)
base = Path(__file__).resolve().parent
db = sqlite3.connect((base/"live-analytics.sqlite").as_uri()+"?mode=ro", uri=True)
zone = dt.timezone(dt.timedelta(hours=8))
now = dt.datetime.now(zone)
midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
coins = ("BTC","ZEC")


def stamp(t):
    return dt.datetime.fromtimestamp(t, zone).strftime("%m-%d %H:%M:%S")


def snapshot(name, before):
    row = db.execute("SELECT t,data FROM snapshot WHERE name=? AND t<=? ORDER BY t DESC LIMIT 1",
                     (name,before)).fetchone()
    return (row[0],json.loads(row[1])) if row else (None,None)


def floating(rows):
    return sum(float(r["unrealised_pnl"]) for r in rows)


def report(title, start):
    end, account = snapshot("account", now.timestamp())
    if not account:
        return
    equity = float(account["total"])+float(account["unrealised_pnl"])
    lines = [f"# {title}  {stamp(start)} 至 {stamp(end)} UTC+8", "",
             f"账户权益 {equity:.6f} USDT，可用 {float(account['available']):.6f} USDT。", "",
             "按品种汇总 Gate 流水，含同合约其他操作。浮盈按期末与期初之差计算，缺期初时显示期末浮盈。", "",
             "|合约|成交笔数|平仓盈亏|手续费|资金费|浮盈变动或期末浮盈|合计 USDT|",
             "|---|---:|---:|---:|---:|---:|---:|"]
    exposure = 0
    total = 0
    details = []
    if now.timestamp()-end > 100:
        details.append("警告：最新账户快照已过期。")
    checkpoint = db.execute("SELECT value FROM cursor WHERE name='cash'").fetchone()
    if not checkpoint or checkpoint[0]<end:
        details.append("警告：资金流水尚未同步到报告时点。")
    for coin in coins:
        t, held = snapshot(coin,end)
        if t != end:
            lines.append(f"|{coin}|快照缺失|||||待核对|")
            total = None
            continue
        exposure += sum(abs(float(r["value"])) for r in held)
        prev, old = snapshot(coin,start-1)
        change = floating(held) - floating(old or [])
        flows = defaultdict(float)
        for kind, amount in db.execute("SELECT kind,sum(amount) FROM cash WHERE coin=? AND t BETWEEN ? AND ? GROUP BY kind",
                                       (coin,start,end)):
            flows[kind] = amount
        fills = db.execute("SELECT count(*) FROM trade WHERE coin=? AND t>=? AND t<?",(coin,start,end+1)).fetchone()[0]
        net = change+flows["pnl"]+flows["fee"]+flows["fund"]+flows["refr"]
        if total is not None:
            total += net
        lines.append(f"|{coin}|{fills}|{flows['pnl']:.6f}|{flows['fee']:.6f}|{flows['fund']:.6f}|{change:.6f}|{net:.6f}|")
        if not prev or start-prev>100:
            details.append(f"{coin} 期初快照缺失或间隔较长，合计为估算。")
    if total is not None:
        lines.append(f"\n两品种合计 {total:+.6f} USDT。")
    if equity>0:
        lines.append(f"\n两个合约的总名义敞口为账户权益的 {exposure/equity:.2f} 倍。")
    peak = drawdown = 0
    count = 0
    for (payload,) in db.execute("SELECT data FROM snapshot WHERE name='account' AND t BETWEEN ? AND ? ORDER BY t",(start,end)):
        row = json.loads(payload)
        value = float(row["total"])+float(row["unrealised_pnl"])-float(row["history"]["dnw"])
        peak = max(peak,value) if count else value
        drawdown = max(drawdown,peak-value)
        count += 1
    lines += [f"\n扣除净转入后的最大回撤 {drawdown:.6f} USDT，基于已采集的 {count} 个账户快照。", *details,
              "\n## 持仓复盘", "", "按完整持仓分钟的标记价估算毛浮盈峰值和毛浮亏谷值，不含进出场所在分钟。", ""]
    for coin,unit in zip(coins,(0.0001,0.01)):
        qty = cost = 0
        outcomes = []
        minutes = []
        slips = []
        delays = []
        paid = 0
        for t, leg, data, client, bar in db.execute("SELECT t,leg,detail,client,bar FROM trade WHERE coin=? AND t<? ORDER BY t,cast(id as integer)",(coin,end+1)):
            fill = json.loads(data)
            size = float(fill["size"])
            if t >= start:
                decision = db.execute("SELECT data FROM decision WHERE coin=? AND bar=?", (coin,bar)).fetchone()
                if coin == "BTC":
                    for rec in db.execute("SELECT data FROM decision WHERE coin='BTC8H' AND bar=?", (bar,)):
                        if json.loads(rec[0])["observed_at"] <= t*1000 + 1000:
                            decision = rec
                if decision:
                    delays.append(t-json.loads(decision[0])["observed_at"]/1000)
                if client in quotes:
                    quote = quotes[client]
                    ref = float(quote["ask" if size>0 else "bid"])
                    slips.append((float(fill["price"])/ref-1)*10000*(1 if size>0 else -1))
            if leg=="open":
                if not qty:
                    opened = t
                    paid = gross = 0
                paid += float(fill["fee"])
                qty += size
                cost += size*float(fill["price"])
            elif qty:
                entry = cost/qty
                gross += (entry-float(fill["price"]))*size*unit
                paid += float(fill["fee"])
                if qty+size==0 and t>=start:
                    fund = db.execute("SELECT coalesce(sum(amount),0) FROM cash WHERE coin=? AND kind='fund' AND t BETWEEN ? AND ?",
                                      (coin,int(opened),int(t))).fetchone()[0]
                    net = gross-paid+fund
                    outcomes.append(net)
                    minutes.append((t-opened)/60)
                    lines.append(excursion(coin,opened,t,entry,qty*unit,f"已平，净额 {net:+.6f}"))
                qty += size
                cost = qty*entry
        if qty:
            lines.append(excursion(coin,opened,end,cost/qty,qty*unit,"持有"))
        if outcomes:
            wins = [x for x in outcomes if x>0]
            losses = [-x for x in outcomes if x<0]
            factor = f"{sum(wins)/sum(losses):.2f}" if losses else "—"
            ratio = f"{statistics.mean(wins)/statistics.mean(losses):.2f}" if wins and losses else "—"
            lines.append(f"- {coin} 已平 {len(outcomes)} 笔，盈利 {len(wins)}，亏损 {len(losses)}，胜率 {len(wins)/len(outcomes):.1%}，平均持仓 {statistics.mean(minutes):.1f} 分钟，盈利因子 {factor}，盈亏比 {ratio}")
        if delays:
            slip = f"{statistics.mean(slips):+.2f} bp" if slips else "缺下单前报价"
            lines.append(f"- {coin} 信号记录至成交平均 {statistics.mean(delays):.2f} 秒，成交相对盘口平均滑点 {slip}。含启动时跟随已有信号的等待时间。")
    lines += ["\n## 异常记录（最近 20 条，历史日志按导入时间显示）",""]
    for t,source,msg in db.execute("SELECT * FROM events WHERE t BETWEEN ? AND ? ORDER BY t DESC LIMIT 20",(start,now.timestamp())):
        lines.append(f"- {stamp(t)} {source} {msg}")
    path = base/(title+".md")
    path.with_suffix(".tmp").write_text("\n".join(lines)+"\n")
    path.with_suffix(".tmp").replace(path)


def excursion(coin,opened,end,entry,units,status):
    high,low = db.execute("SELECT max(h),min(l) FROM candle WHERE series=? AND t>? AND t+60<=?",
                          ("mark_"+coin+"_USDT",opened,end)).fetchone()
    result = f"- {coin} {stamp(opened)} {'多' if units>0 else '空'} {status}，均价 {entry:.4f}"
    if high and low:
        moves = [(x-entry)*units for x in (high,low)]
        result += f"，最大浮盈 {max(0,*moves):.6f}，最大浮亏 {min(0,*moves):.6f} USDT"
    return result


quotes = {}
log = base/"execution.jsonl"
if log.exists():
    for line in log.open():
        try:
            item = json.loads(line)
        except ValueError:
            continue
        pre = item.get("pre",{})
        if "received" in pre and 0 <= item["submitted"]-pre["received"] <= 2000:
            quotes[item["client"]] = pre

for title, date in [("daily",midnight),("weekly",midnight-dt.timedelta(days=now.weekday())),
                    ("monthly",midnight.replace(day=1)),("since-start",dt.datetime.fromtimestamp(1797001200,zone))]:
    report(title,max(1797001200,int(date.timestamp())))
