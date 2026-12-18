# Trade Live

Trade Live 是面向 Gate.io USDT 永续合约的行情、策略回测与模拟交易控制台。它支持多周期策略寻优、SQLite 持久化和实盘账户只读查询。

## 与 TickWire 的关系

Trade Live 是由 [waterinfor](https://github.com/waterinfor) 独立维护的项目，基于 Mathieu Colmon 和 TickWire 贡献者维护的 [TickWire](https://github.com/Mathieu2301/TickWire) v0.8.0 构建。依赖的上游基准为 [`1e3019970e563934db46ee1c1a34785de4eff78f`](https://github.com/Mathieu2301/TickWire/commit/1e3019970e563934db46ee1c1a34785de4eff78f)。

本仓库通过 [`tickwire-gateio.patch`](tickwire-gateio.patch) 为 TickWire 增加 Gate.io 现货与永续行情、双向回测和 SQLite 存储支持。上游代码及补丁所含的上游内容遵循 ISC 许可，原始版权及许可声明见 [`LICENSE-TickWire`](LICENSE-TickWire)。

模拟订单执行与重启对账已合并至 [execution](execution/README.md)。使用 Node.js 24 或更高版本，在仓库根目录执行 `npm ci` 安装执行器依赖，在 `demos` 下执行 `npm ci` 安装控制台依赖。TickWire 仍按下方说明准备。

控制台默认读取 `execution/data/` 的模拟账本。沿用已有部署时用 `TRADE_EXECUTION_STATE` 指向原账本目录。默认不迁移或覆盖已有数据。BTC 和 ZEC 的实盘执行器源码分别位于 `btc-live/` 和 `zec-live/`，交易复核工具位于 `live-review/`。线上模拟对比说明见 [ZEC 滚动验证](demos/zec-forward.md)。

仓库不包含账户凭证、密钥、运行账本或交易日志。密钥文件应保留在仓库外。

## 实盘运行与复核

- [常驻服务](resident/README.md) 分别使用 trade-live-btc 和 trade-live-zec 两个独立进程处理 BTC 15 分钟和 ZEC 1 小时信号。模拟交易可独立调度。
- [SOL 独立实盘](sol-live/README.md) 使用 1 小时 EMA 35/250 突破与 0.50% 缓冲，单边目标为 0.5 SOL，使用独立开关、锁和账本。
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

### 模拟交易与实盘信号

`node demos/btc15-paper.mjs` 运行 BTC 15 分钟模拟盘，加参数 `btc6h` 运行独立的 6 小时策略。
`node demos/zec1h-paper.mjs SOL` 运行小时策略，支持 ZEC、ETH、SOL 和 XRP。
这些入口依赖 `resident/signal.mjs` 和 `resident/schedule.mjs`，部署时一起更新。
模拟盘应使用独立的 `TRADE_LIVE_DB`，不能与常驻实盘服务共用决策表。

云端模拟盘将 [moni-run.sh](moni-run.sh) 部署为 `run.sh`，由原有分钟任务执行 `run.sh --publish`。BTC 8 小时（主策略，EMA 80/100、缓冲 0.35%、5 张）、ZEC、ETH、SOL、XRP 和独立的 BTC 6 小时各用一个子进程。每个策略按顺序生成信号和执行模拟订单，信号失败时仅跳过该策略的执行。信号和执行分别限时 100 秒和 45 秒，超时先发送 TERM，5 秒后仍未退出再发送 KILL。

- 仅首次从主账本 BTC 15 分钟切换时，在调度维护锁内备份并校验信号库、执行账本和模拟交易所，再从云端模拟盘根目录执行 `./bin/node demos/btc8h-migrate.mjs`。脚本核对 15 分钟决策和持仓，保留原现金及仓位，用 4 小时行情校验 800 根预热 K 线，用分钟行情核对最后完整的 8 小时 K 线。确认新账本检查点对齐且成交数不变后再启用新的 run.sh。不要在同一账本同时运行 btc15 和 btc8h。后续由 `demos/btc15-paper.mjs btc8h` 处理新收盘，原 15 分钟表保留供复查。
- 每个策略独占 `data/parallel/<策略>.lock`。下次调度只跳过仍在运行的策略。每轮对 `data/run.lock` 持共享锁，维护时对同一文件取排他锁。BTC 6 小时继续单独使用 `data/btc6h/` 账本。
- `data/parallel/<策略>.next` 记录进行中的输出，完成后原子替换同名 `.log`。发布模式每完成一个策略就更新 `data/latest.log` 并追加到 `../live-review/signals-YYYY-MM-DD.log`。汇总文件包含各策略最近一次完成的结果，时间可能不同。不要再从定时任务重定向到 `latest.log` 或重复归档。省略 `--publish` 时仅将分策略结果输出到终端并保留分策略日志。
- 使用 Linux 的 Bash、flock 和 GNU timeout。运行 `node --test execution/paper-schedule.test.mjs` 在临时目录验证任务重叠与失败隔离。

- 模拟与实盘共用 `prepareSignal`、`verifiedBars` 和 `signalSide`。时间戳表示开盘时刻。例如 09:00 后的小时决策记录 08:00，取数到 08:59:59.999。BTC 6 小时按 UTC 对齐，验证全部 6 根小时线后取最后一根的收盘价。
- 新决策与漏跑区间均绕过通用缓存，逐根与 1 分钟线核对时间和开高低收。BTC、ZEC、SOL 成交额异常只记录告警，ETH、XRP 保留原成交额校验。重试后仍失败、报价失效或跨过新周期时不推进决策。漏跑时只按最新目标调仓，不补造历史成交。
- 首次运行或升级时按完整时间范围重取均线预热数据，用 5 分钟线校验价格，ETH 及 BTC 6 小时的较长窗口用 30 分钟线。预热期成交额聚合差异会告警。模拟行情使用独立的 `:paper-v1` 缓存，与决策和模拟成交一起提交。升级后的下一次决策会复核上一个收盘价，必要时补算其方向，保留原始决策和账本。旧收益仍可能受错位影响。
- 仓库默认模拟仓位、费率和滑点见 `demos/paper-settings.mjs`，已有部署可能不同。BTC 15 分钟采用 EMA 80/100 和 0.35% 突破缓冲。策略按买卖盘口模拟成交，独立执行账本使用决策收盘价撮合，两者均未计资金费。状态接口为 `GET /api/paper/btc-15m`。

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
