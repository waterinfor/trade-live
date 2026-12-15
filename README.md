# Trade Live

Trade Live 是面向 Gate.io USDT 永续合约的行情、策略回测与模拟交易控制台。它支持多周期策略寻优、SQLite 持久化和实盘账户只读查询。

## 与 TickWire 的关系

Trade Live 是由 [waterinfor](https://github.com/waterinfor) 独立维护的项目，基于 Mathieu Colmon 和 TickWire 贡献者维护的 [TickWire](https://github.com/Mathieu2301/TickWire) v0.8.0 构建。依赖的上游基准为 [`1e3019970e563934db46ee1c1a34785de4eff78f`](https://github.com/Mathieu2301/TickWire/commit/1e3019970e563934db46ee1c1a34785de4eff78f)。

本仓库通过 [`tickwire-gateio.patch`](tickwire-gateio.patch) 为 TickWire 增加 Gate.io 现货与永续行情、双向回测和 SQLite 存储支持。上游代码及补丁所含的上游内容遵循 ISC 许可，原始版权及许可声明见 [`LICENSE-TickWire`](LICENSE-TickWire)。

模拟订单执行与重启对账已合并至 [execution](execution/README.md)。使用 Node.js 24 或更高版本，在仓库根目录执行 `npm ci` 安装执行器依赖，在 `demos` 下执行 `npm ci` 安装控制台依赖。TickWire 仍按下方说明准备。

控制台默认读取 `execution/data/` 的模拟账本。沿用已有部署时用 `TRADE_EXECUTION_STATE` 指向原账本目录。默认不迁移或覆盖已有数据。BTC 和 ZEC 的实盘执行器源码分别位于 `btc-live/` 和 `zec-live/`，交易复核工具位于 `live-review/`。线上模拟对比说明见 [ZEC 滚动验证](demos/zec-forward.md)。

仓库不包含账户凭证、密钥、运行账本或交易日志。密钥文件应保留在仓库外。

## 实盘运行与复核

- [常驻服务](resident/README.md) 并行处理 BTC 15 分钟和 ZEC 1 小时信号。模拟交易可独立调度。
- 在控制台的「交易 → Gate.io → 实盘交易」中，「实盘持仓」显示当前仓位，「线上实盘历史」可查询已平仓合约的价格曲线、成交回合与委托明细。默认查询最近 7 天，单次最长 31 天。
- 在仓库根目录运行 `npm run probe:gate`，无需密钥即可测试 Gate 公共行情 REST 响应与 WebSocket 报价时效。测速不会下单。运行 `npm test` 可检查信号一致性、执行恢复和盘口采集。

---

## 一、仓库与目录结构

- **`TickWire/`**（按下方快速启动步骤检出上游基准并应用补丁）：
  - `src/gateio/client.ts`：Gate.io API v4 HMAC-SHA512 签名、账户权限矩阵探针（`inspectAccount`）、现货 Top10 与永续 Top5 成交额排行（`topSpotTickers` / `topFuturesTickers`）。
  - `src/gateio/provider.ts`：`GateioProvider`（现货 950 根窗口分页、盘口报价与 WebSocket 订阅）。
  - `src/gateio/futures.ts`：`GateioFuturesProvider`（`id: 'gateio-futures'`，USDT 永续合约 1900 根分页与 9950 根深度限制自动钳位）。
  - `src/backtest/backtest.ts`：新增 `allowShort` 双向开仓、`ctx.short()`、`ctx.cover()`、`ctx.close()`、1x 保证金爆仓保护与多空回合标识 `side: 'long' | 'short'`。
  - `tests/providers/gateio.test.ts` & `tests/backtest.test.ts`：覆盖行情分页、双向成交与跳空爆仓结算。
- **`demos/`**（工作区脚本与 Web 控制台）：
  - `demos/futures-optimizer.mjs`：零分配快速网格引擎（与 `TickWire` `backtest()` 误差 `< 1e-6`）及 `14 × 14` 双均线 `(N1/N2)` 寻优与热力图生成。
  - `demos/04-optimize-futures-strategies.mjs`：一键同步 Top5 永续合约 4 周期数据并运行双策略寻优。
  - `demos/server.mjs` & `demos/public/index.html`：本地 HTTP 服务与行情、策略、交易三个页面。
  - `demos/01-market-and-backtest.mjs`、`02-learn-strategy-and-guard.mjs`、`03-sync-gateio-top10.mjs`：缓存加速、交割单策略归因、风控护栏与现货 Top10 演示脚本。

---

## 二、Gate.io Top 5 永续合约双策略寻优汇总

下表保留修复 RSI 过滤和跳空爆仓结算前的历史结果。按第三节重新运行寻优可生成当前策略的报告。

回测统一设置：初始资金 `10,000 USDT`、Gate.io 永续 Taker 手续费 `0.075%`、滑点 `0.03%`、严格次根 K 线开盘价撮合（无未来函数）。`1h`（8,760 根）与 `1d`（365 根）为完整 **365 天**；`30m`（~9,968 根）覆盖约 **207.6 天**，`15m`（~9,987 根）覆盖约 **104 天**（受 Gate.io 接口 10,000 根历史上限约束）。

### 1. 策略一：内置双向策略（EMA + RSI）全周期最优参数
| 合约 | 24h 成交额 | 1 年持有 | 最优周期 | 最优参数 | 双向收益 | 做多盈亏 | 做空盈亏 | 最大回撤 | 夏普 |
| :--- | ---: | ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| `BTC/USDT` | 43.41 亿 | -47.5% | `1d` | `EMA 12/50 · 无RSI过滤` | **+85.74%** | +1,214.5 | +7,359.4 | 14.6% | 1.94 |
| `ETH/USDT` | 33.32 亿 | -52.9% | `1d` | `EMA 8/50 · 无RSI过滤` | **+138.86%** | +3,239.0 | +10,647.1 | 16.2% | 2.20 |
| `ZEC/USDT` | 11.19 亿 | +115.3% | `1d` | `EMA 12/26 · RSI(60/75)` | **+249.71%** | +16,581.2 | +8,389.7 | 57.8% | 1.71 |
| `SOL/USDT` | 4.88 亿 | -55.1% | `1d` | `EMA 12/50 · 无RSI过滤` | **+83.28%** | +732.3 | +7,595.4 | 34.1% | 1.57 |
| `XRP/USDT` | 4.16 亿 | -61.5% | `1d` | `EMA 30/50 · RSI(70/80)` | **+82.13%** | -1,131.8 | +9,344.9 | 41.6% | 1.45 |

### 2. 策略二：自定义双均线策略（`20/60` 基准 vs 14×14 `N1/N2` 品种专属最优）
规则：*N2 均线上方只多不空（破 N1 均线做多，跌破 N1 平仓）；N2 均线下方只空不多（破 N1 均线做空，收回 N1 平仓）*。

| 合约 | 原始 `SMA 20/60` (`1h` / `1d`) | 纯双均线最优 (`N1/N2`, `1d`) | 纯双均线收益 (`1d`) | 纯双均线最优 (`1h`) | 含缓冲综合最优 (全周期) | 综合最优收益 |
| :--- | ---: | :--- | ---: | :--- | :--- | ---: |
| `BTC/USDT` | -64.7% / +54.5% | `SMA 25/30` | **+82.4%** | `SMA 80/300` (-1.2%) | `1d SMA 18/50 · 顺势 · 缓冲0.35%` | **+111.3%** |
| `ETH/USDT` | -55.7% / +33.0% | `SMA 35/40` | **+199.2%** | `EMA 80/300` (+21.7%) | `1d SMA 35/40 · 突破` | **+199.2%** |
| `ZEC/USDT` | +15.3% / +116.3% | `SMA 10/30` | **+318.0%** | `SMA 35/40` (+199.4%) | `1h EMA 25/30 · 突破 · 缓冲0.35%` | **+458.9%** |
| `SOL/USDT` | -59.3% / -4.6% | `EMA 7/50` | **+115.0%** | `SMA 50/300` (+4.6%) | `1d EMA 7/50 · 突破` | **+115.0%** |
| `XRP/USDT` | -75.2% / +27.1% | `EMA 35/40` | **+115.1%** | `SMA 80/150` (+4.0%) | `1d EMA 35/40 · 突破` | **+115.1%** |

---

## 三、快速启动

控制台和工作区脚本共用 SQLite 数据库 `data/trade-live.sqlite`（Node.js 24）。
可用 `TRADE_LIVE_DB` 指定其他路径。首次从原文件版升级时，先停止旧服务，在项目根目录构建 TickWire 后执行
`node demos/import-legacy.mjs`。迁移读取 `demos/.cache`、`.cache-cli` 和 `.guard-state`，并保留原文件。
同一路径成功导入后可安全重跑。迁移另一个旧副本时，将它的 demos 目录作为参数，先导入要优先保留的副本。

行情按数据源、交易对、周期、开盘时间存入 `candles`，已请求的区间存入 `coverage`。
新行情由交易所补齐，历史查询走数据库索引。寻优批次和每个合约周期的结果分别存入
`reports` 和 `report_results`，其中保留参数、指标、净值曲线及热力图。
通过 `best_parameters` 视图可查询每个批次两种策略的最优参数。交互回测存入 `backtest_runs`。
模拟订单、风控计数、熔断状态及审计事件也存入同一数据库。

控制台默认展示最新的 v2 报告。历史报告可通过
`/api/futures/report?generatedAt=<报告的 UTC 时间>` 读取。
数据库使用 WAL；运行中备份请使用 SQLite 的在线备份接口或 `VACUUM INTO`。

### BTC 15 分钟模拟盘

`node demos/btc15-paper.mjs` 检查最新收盘 K 线。策略固定使用 EMA 80/100、突破和 0.35% 缓冲，
目标持仓为 −0.001、0 或 +0.001 BTC。起始模拟资金为 10,000 USDT，每笔按盘口买一或卖一、
0.03% 滑点和 0.075% 手续费撮合，未计资金费。首次从空仓开始；中断后回看漏过的信号，
按当前报价调到最新目标仓位。每根 K 线的决定与对应成交在同一 SQLite 事务中写入。
状态接口为 `GET /api/paper/btc-15m`。

### 行情、策略和交易控制台

- 行情支持交易所切换、合约搜索、服务端分页和可配置的刷新频率。K 线使用 KLineChart 显示 EMA 和 RSI。
- 策略页按策略展示回测结果、最优参数和历史报告。报告支持 gzip 压缩和条件请求。
- 交易页按交易所、模拟盘和实盘切换。Gate.io API 凭证加密保存在本地 SQLite，实盘页面查询余额、持仓、权限、委托与成交。
- Gate.io 模拟执行读取独立执行器的账本，展示 BTC、ZEC、ETH、SOL、XRP 的持仓与成交。平仓按 FIFO 关联开仓，已实现盈亏扣除双边手续费。可用 `TRADE_EXECUTION_STATE` 指定账本目录。

```powershell
# 首次检出时，在工作区根目录还原 TickWire（需要 Git 和 Node.js 24）
git clone https://github.com/Mathieu2301/tickwire.git TickWire
git -C TickWire checkout --detach 1e3019970e563934db46ee1c1a34785de4eff78f
git -C TickWire apply --ignore-space-change ../tickwire-gateio.patch

# 安装锁定版本的依赖并构建 demos 导入的 dist/index.js
npm ci --prefix TickWire --ignore-scripts
node ./TickWire/node_modules/typescript/bin/tsc -p ./TickWire/tsconfig.build.json
npm --prefix TickWire test

# 2. 重新同步并执行双策略寻优
node .\demos\04-optimize-futures-strategies.mjs

# 3. 安装图表依赖并启动本地 Web 控制台（默认监听 http://localhost:16666）
npm ci --prefix demos --ignore-scripts
node .\demos\server.mjs
```

> 安全提醒：`gateio-key.txt` 及本地 `.cache/` 已加入 `.gitignore`，切勿将真实 API Secret 提交至代码仓库。
