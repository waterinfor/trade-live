# 常驻实盘服务

服务模板以 /opt/trade-live 和专用用户 trade 为例。安装前请按实际环境替换示例路径和用户，确保服务用户具备所需的运行目录权限。systemd 使用该目录作为 HOME，运行数据位于 gate-io 下。trade-live.service 通过两把已有的 worker.lock 独占 BTC 和 ZEC 执行权。服务启动后立即检查一次，随后在每分钟第 1.2 秒并发运行两个品种。BTC 使用 15 分钟 K 线，ZEC 使用 1 小时 K 线。

## 状态检查

以服务用户身份在示例目录中执行以下只读命令。

```bash
cd /opt/trade-live
systemctl show trade-live -p ActiveState -p MainPID -p NRestarts -p WatchdogTimestamp -p MemoryCurrent
tail -n 3 gate-io/btc-live/worker.log
tail -n 3 gate-io/zec-live/worker.log
head -n 12 gate-io/live-review/since-start.md
HOME=/opt/trade-live .runtime/bin/node resident/live.mjs --check
```

只读检查要求开关已启用、信号新鲜、账户绑定匹配、目标与交易所持仓及本地账本一致，并且没有未处理的委托。在交易进行时可能暂时不满足这些条件。

## 运行约束

- 服务读取总开关 gate-io/LIVE_ENABLED 和两个品种各自的 LIVE_ENABLED。停用某个开关后，该品种暂停执行。开关不会平仓。
- 新信号沿用原决策表和上一根 K 线的仓位方向。为兼容表结构，历史模拟现金和权益字段沿用末次值。实盘权益、手续费及盈亏以 Gate 复盘为准。
- 常驻服务不执行模拟交易。复盘采集、报告和备份可单独调度。
- 两个策略共用一个 Node.js 进程。单轮超过 90 秒会退出，进程不响应由 systemd 的 120 秒看门狗兜底。异常退出后等待 5 秒重启。主动停止服务不会触发自动重启。
- 单个品种连续三轮失败触发服务重启。重启后先查未完成委托，异常状态无法对账时会拦截交易。不可通过清空账本或删除委托记录强制恢复。
- 如需回退到定时任务，可使用 resident/generate.mjs 和原执行器。回退前须停用常驻服务并确认两把锁已释放。不要恢复包含模拟盘的旧定时表，不要同时在其他服务器启用实盘。
- 复盘依赖 live-review/collect.py 和 replay.mjs，策略变更时需一并验证独立复算结果和版本归档。
