# Trade Live 执行模块

本项目是 trade-live 的独立 Gate.io USDT 永续执行器。它以只读方式读取策略决策，通过 CCXT Gate 构造订单并解析订单、逐笔成交及持仓。默认使用本地模拟交易所，启用测试网或实盘时通过对应 Gate API 下单、撤单并查询成交。

## 启动与验收

需要 Node.js 24 或以上。在仓库根目录执行：

```sh
npm ci
cd execution
npm test
```

在 WSL 使用已有策略，以下路径可替换为其他 trade-live SQLite 副本：

```sh
node worker.mjs --source ../data/trade-live.sqlite --strategy btc15 --state ./data
node worker.mjs --source ../data/trade-live.sqlite --strategy zec1h --state ./data
```

默认只执行一轮。添加 `--watch` 会每 15 秒读取该策略的最新目标。重启时使用同一 `--state` 目录恢复。五个品种可共用模拟目录。新账本从空仓开始，首次同步最新目标仓位。

- `btc15` 读取 `btc15_decisions.position_btc`，模拟规格为 0.0001 BTC/张。
- `zec1h` 读取 `zec1h_decisions.position_zec`，模拟规格为 0.01 ZEC/张。等值 0.001 BTC 换算已由上游策略完成。
- `eth1h`、`sol1h` 和 `xrp1h` 分别读取对应的小时策略决策。
- 模拟市场单以最近决策的收盘价为参考，加 0.03% 方向性滑点和 0.075% 成交手续费。该模型用于验证订单生命周期，和原模拟盘按买卖盘口撮合的收益可能不同。
- `execution.sqlite` 保存意图、交易所订单号、成交明细和处理进度。`paper-gate.sqlite` 单独持久化下单请求及交易所撮合结果。恢复时保留两个文件各自的完整事务状态。

## 成交后崩溃测试

测试创建独立的临时账户，实际启动 Node 子进程。新信号先在本地提交意图；模拟交易所接受并提交成交后，`--crash-after-fill` 强制终止进程，此时本地还没有交易所订单号和成交记录。

重启后按稳定的 Gate 自定义订单号找回订单，再读逐笔成交和交易所持仓。成交以品种和交易所成交号去重，在一个 SQLite 事务内同步成交与订单状态。只有交易所仓位与本地成交汇总一致才允许继续。反手先发送 reduce-only 平仓单，对账后再开另一方向。测试核对下单请求的原始数量，可发现多发一次后被模拟交易所拒绝的情况。

提交结果未知、查询失败或成交记录暂时不可见时保留原意图，下轮按 Gate 自定义订单号查询。如果进程在意图落盘和发送请求之间中断，订单可能长期查不到，需要人工核实。对账会比对订单累计成交量、去重后的逐笔成交和实际仓位，再把成交与意图状态写入一个 SQLite 事务。撤单后未完成的意图暂停该品种，等待核对剩余仓位。

## Gate 测试网与实盘

测试网需要专用的 `GATE_TESTNET_API_KEY`、`GATE_TESTNET_API_SECRET` 和具有 USDT 永续交易权限的单向持仓账户。测试与实盘账本分别为 `execution-testnet.sqlite` 和 `execution-live.sqlite`，都绑定 Gate 账户 ID。工作进程按订单号轮询成交回报。已有未知持仓或挂单时暂停发送新委托。

```sh
# 使用当前策略决策在测试网执行一轮
node worker.mjs --mode testnet --source /path/to/trade-live.sqlite --strategy btc15

# 撤销该策略品种账本中正在跟踪的委托，然后核对已成交数量及仓位
node worker.mjs --mode testnet --strategy btc15 --cancel-pending

# 使用一个空仓、无 BTC 挂单的专用测试网账户做端到端验收
npm run test:gate-testnet
```

端到端验收使用 Gate 测试网最小 BTC 合约数量。它启动子进程，在交易所确认订单后、程序写入成交前强制退出，核实测试网成交，再重启两次并检查成交单号与仓位。随后用 reduce-only 回到空仓，创建并撤销一笔 post-only 限价单。验收会输出独立账本和决策库所在目录，出错时可据此核对待处理订单和仓位。

实盘入口需要同时指定 `--mode live --enable-live` 并配置 `GATE_LIVE_API_KEY` 和 `GATE_LIVE_API_SECRET`。这个入口会向 Gate 正式环境发送真实委托。首次运行应使用对应合约空仓且无挂单的专用账户。测试网端到端验收需要通过后再启用实盘。

## 参考实现

- [CCXT Gate 适配器](https://github.com/ccxt/ccxt/blob/ca3494df21cd9e4a6aa47c3338b886eacd28eee1/ts/src/gate.ts)，本项目 npm 依赖锁定为 4.5.96。
- [Hummingbot Gate 永续连接器](https://github.com/hummingbot/hummingbot/blob/3351adad0a09f6a57a202219d3e52fe794672421/hummingbot/connector/derivative/gate_io_perpetual/gate_io_perpetual_derivative.py) 与[订单跟踪器](https://github.com/hummingbot/hummingbot/blob/3351adad0a09f6a57a202219d3e52fe794672421/hummingbot/connector/client_order_tracker.py)。本项目参考订单、成交、持仓分开核实的流程，自行实现持久化和恢复。
- [Gate 永续 API](https://www.gate.com/docs/developers/apiv4/en/futures/)。已成交订单可以用创建时的自定义 text 查询；零成交且已取消的订单有查询时限。
