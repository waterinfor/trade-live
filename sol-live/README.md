# SOL 一小时独立实盘

服务 `trade-live-sol.service` 与 `trade-live-btc.service`、`trade-live-zec.service` 分别持有各自品种的执行锁，独立调度和重启。
当前部署的工作根目录为 `/root/trade-live`。工作进程只操作 Gate USDT 双向持仓账户的 SOL_USDT 永续合约。

- 实盘使用 EMA 35/250，收盘突破缓冲 0.50%。使用 2,000 根已收盘小时线预热，初始化时用 30 分钟线核验历史，新小时线用分钟线核验。与模拟盘共用行情校验和突破逻辑，模拟盘保留原 SMA 参数。
- 从旧版本升级时，先核对空仓与挂单，备份账本和信号库，按原检查点补齐并核验 2,000 根预热行情。保留已处理的目标，不重新初始化或补下历史订单。缺少预热数据时新决策会被拒绝。
- 账户最低下单量需为 0.1 张，乘数需为 1 SOL。单边目标为 0.5 SOL，反手先用 reduce-only 平仓，对账确认后再开仓。服务不调整杠杆、保证金模式或账户持仓模式。
- 运行前核对账户与原 BTC、ZEC 账本的绑定。出现无法解释的持仓或挂单时不发送新委托。部分成交、未知回执需先对账，禁止删库重试。
- 行情和目标保存在 `gate-io/sol-live/signals.sqlite`，委托与成交在同目录的 `execution.sqlite`。程序位于 `sol-service/sol-live`，共享策略模块副本位于 `sol-service/resident`。TickWire、demos、execution、zec-live 使用主项目的依赖，更新前需验证兼容性。

SOL 每分钟第 1.2 秒独立运行，整点收盘后首次读取新小时线。新小时线与 BTC、ZEC 使用[相同的校验与重试机制](../resident/README.md)。每组并行请求限时 3 秒，每段最多 40 组，共用 57 秒预算。开高低收须严格一致，成交额异常只记录告警。价格或时间校验持续失败时记录 `deferred`，保留上一决策，不执行委托，下一分钟重新读取。账户、账本、历史预热和交易异常仍走原有保护流程。

在实盘主机的工作根目录执行只读检查。

```bash
systemctl show trade-live-sol -p ActiveState -p MainPID -p NRestarts -p WatchdogTimestamp
journalctl -u trade-live-sol -n 10 --no-pager
HOME=/root/trade-live .runtime/bin/node sol-service/sol-live/worker.mjs --check
```

如需暂停 SOL，单独停止 `trade-live-sol.service`。如需同时关闭其开机自启，使用 `systemctl disable --now trade-live-sol.service`。
服务还要求总开关和 `gate-io/sol-live/LIVE_ENABLED` 同时存在。只暂停 SOL 时保留总开关。
停止或停用服务不会平仓，也不会撤销已送出的委托，持仓需另行核实。
