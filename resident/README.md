# 常驻实盘服务

服务模板以 /opt/trade-live 和专用用户 trade 为例。安装前请按实际环境替换示例路径和用户，确保服务用户具备所需的运行目录权限。systemd 使用该目录作为 HOME，运行数据位于 gate-io 下。BTC、ZEC、SOL 分别由 `trade-live-btc.service`、`trade-live-zec.service`、`trade-live-sol.service` 管理。每个服务只持有本品种的 worker.lock。BTC 在交接前使用 15 分钟线，交接后使用 8 小时线，ZEC、SOL 使用小时线。三个品种启动后各自检查，随后每分钟第 1.2 秒独立运行。

## BTC 平仓后切换

BTC 独立信号库中的 btc8h_plan 记录交接进度。只读检查输出 waiting 时保留原仓，原 15 分钟首次退出或反手后进入 closing，执行目标固定为零。确认交易所和账本空仓、无未完成委托后，使用 800 根经校验的 8 小时线预热，原子写入空仓起点和激活时间。btc8h 状态下使用 btc8h-dual 和独立的 btc8h_decisions，只处理之后的完整收盘信号（UTC+8 每日 00、08、16 时）。复盘以 BTC8H 区分同一开盘时间的不同周期，成交仍在 BTC 账本中。

交接计划存在时不得使用仅支持 15 分钟的旧执行器或旧重建脚本回退。保留 BTC 执行账本和含交接状态的信号库。若出现未确认成交，先核对账本、委托和交易所实际持仓。

## 状态检查

以服务用户身份在示例目录中执行以下只读命令。

```bash
cd /opt/trade-live
systemctl show trade-live-btc trade-live-zec trade-live-sol -p ActiveState -p MainPID -p NRestarts -p WatchdogTimestamp -p MemoryCurrent
tail -n 3 gate-io/btc-live/worker.log
tail -n 3 gate-io/zec-live/worker.log
head -n 12 gate-io/live-review/since-start.md
HOME=/opt/trade-live .runtime/bin/node resident/live.mjs --check btc
HOME=/opt/trade-live .runtime/bin/node resident/live.mjs --check zec
HOME=/opt/trade-live .runtime/bin/node sol-service/sol-live/worker.mjs --check
```

只读检查要求开关已启用、信号新鲜、账户绑定匹配、目标与交易所持仓及本地账本一致，并且没有未处理的委托。在交易进行时可能暂时不满足这些条件。

## 服务隔离与切换

- 常驻入口必须明确指定单个品种（`--resident btc` 或 `--resident zec`），并由对应的 systemd 单元获取原执行锁。只读入口不带品种时仍可检查 BTC 与 ZEC 两者。SOL 使用独立入口。
- BTC 和 ZEC 分别使用 `gate-io/btc-live/signals.sqlite` 和 `gate-io/zec-live/signals.sqlite`，各自目录下的 `execution.sqlite` 继续记录实际成交。信号库缺失时对应服务会拒绝启动。各自发布 latest.btc.log 和 latest.zec.log，仅合并兼容旧监控的 latest.log 时短暂加锁。查看单品种健康应核对其 worker.log 的时间和状态。
- 进程重启、信号库和执行账本按品种隔离。主机、交易所账户、网络、凭证及总开关仍共享。
- 迁移前备份服务定义、代码与数据库快照，并确认无在途委托、交易所持仓与账本相符。先停止并禁用旧 trade-live.service，确认两把执行锁均已释放，屏蔽旧单元后再启用两个新服务。回退时先停止两个新服务，核对锁和持仓后恢复原入口及单元。保留最新运行账本。
- Gate 客户端从锁定的 CCXT 版本直接加载 Gate 类。升级依赖时核对模块路径和类身份，并复测持仓、订单与恢复逻辑。

## 从共享信号库迁移

先用 SQLite 在线备份保存共享库、执行账本和复盘库，另存代码和服务定义。以下命令仅适用于从零仓位开始、无漏周期的连续历史。输出目录必须尚不存在。曾修复行情缓存时，传入修复前最后一份完整快照，程序用其原始行情回放当时的决策，旧行情不写入新库。没有修复历史时省略 `--archive` 及其参数。

```bash
node resident/split-signals.mjs backup/signals.sqlite stage --archive backup/before-repair.sqlite
node resident/split-signals.mjs gate-io/moni-trade/data/signals.sqlite stage --verify --archive backup/before-repair.sqlite
```

核对数据、回放、复盘和持仓后，在两个收盘时点之间安装各自的信号库，禁止覆盖已有文件。暂停两个写入进程后对最终目录再执行一次 `--verify`，确认无新增或遗漏记录再切换。复盘和备份同步迁移，保留原库和历史指标。旧库在切换后停止更新，一旦新库有新增决策，回退前须先对齐最新信号和实际仓位。始终保留当前执行账本。

## 行情校验与历史修复

时间戳表示开盘时刻。每次增量读取从上一决策的下一根开始，到最后一个已收盘周期末毫秒为止。新行情绕过旧覆盖记录，分别请求主周期和 1 分钟线，要求主周期和分钟线均已收盘、完整、连续，开高低收合法且聚合后一致。

BTC、ZEC、SOL 在收盘后约 1.2 秒并行获取主周期和分钟线。三品种实盘与模拟盘只记录成交额异常，不因成交额二次确认或阻止决策。成交额取 Gate 的 sum，缺失或无效的主周期成交额在行情库用 0 占位，避免混入合约张数。ETH、XRP 模拟策略保留原成交额校验。

实盘与模拟 CLI 关闭行情客户端内部重试。每组请求限时 3 秒，同一轮所有行情分段共用 57 秒预算，每段最多读取 40 组。前 10 秒价格或时间校验不符等待 750 毫秒，之后每 2 秒复核。请求错误和超时退避至最多 5 秒，HTTP 429 等待 5 秒。预算用尽保留检查点，下一分钟继续检查。重试范围不包括下单、撤单和账本操作。

用 `journalctl -u trade-live-btc -u trade-live-zec -u trade-live-sol --since today -o cat | grep -E 'candle_|signal_timing'` 查看行情日志。`candle_retry` 记录失败分类与等待时间，`candle_turnover_warning` 记录异常成交额及相对偏差超过浮点误差阈值 1e-9 的情况。`candle_ready` 表示首组通过，`candle_recovered` 表示重试通过，`candle_failed` 表示本轮未通过。成交额告警包含 time、nativeVolume、minuteVolume 和 relative。`bar` 是开盘时间戳，`elapsedMs` 从本批次首次请求开始计算。`requestMs`、`validationMs`、`waitMs` 分别为本批累计并行请求耗时、校验耗时和实际等待时间，`computeMs` 为信号计算耗时。收盘到决策耗时用 `observed_at - bar_time - 周期毫秒数` 核对。

首次修复旧版缓存时，在隔离目录运行以下命令。第二个路径必须尚不存在。工具只读取原库，输出独立校验库，不接入下单模块。

```bash
node --import ./execution/gate-network.mjs resident/rebuild.mjs gate-io/moni-trade/data/signals.sqlite ./verified.sqlite
```

该工具适用于原始连续决策历史仍在 Gate 分钟线可查范围内、首笔之前为零仓位的迁移。更早的预热区间用 5 分钟线校验价格，要求原缓存与重新获取的原生周期行情逐字段相同。预热区间成交额聚合差异会告警。决策区间始终严格核验分钟价格聚合。若超出留存范围、历史存在缺口或原库已部分修复，需另行核对归档数据。

只在工具成功退出、两种回放目标与最新原目标一致、实盘只读检查通过且未跨周期时切换。先备份数据库和代码。仅替换相应的 candles 和 coverage，保留原决策、指标快照和执行账本。校验库只含增量测试用的部分决策，禁止直接覆盖实盘数据库。切换后再次运行只读检查。

## 运行约束

- BTC、ZEC 下一次开仓分别使用 10 张和 20 张。升级前已持有的 5 张在同向信号和重启时保持原量。退出时仅按实际持仓平仓，反手需确认平仓后再按新手数开仓。

- 服务读取总开关 gate-io/LIVE_ENABLED 和两个品种各自的 LIVE_ENABLED。停用某个开关后，该品种暂停执行。开关不会平仓。
- 新信号沿用原决策表和上一根 K 线的仓位方向。为兼容表结构，历史模拟现金和权益字段沿用末次值。实盘权益、手续费及盈亏以 Gate 复盘为准。
- 常驻服务不执行模拟交易。复盘采集、报告和备份可单独调度。
- BTC 与 ZEC 各用一个 Node.js 进程。单轮超过 90 秒会退出，进程不响应由 systemd 的 120 秒看门狗兜底。异常退出后等待 5 秒重启。主动停止服务不会触发自动重启。
- BTC 或 ZEC 连续三轮失败时只重启对应服务。重启后先查未完成委托，异常状态无法对账时会拦截交易。不可通过清空账本或删除委托记录强制恢复。
- 如需回退到定时任务，可使用 resident/generate.mjs 和原执行器。回退前须停用常驻服务并确认两把锁已释放。不要恢复包含模拟盘的旧定时表，不要同时在其他服务器启用实盘。
- 复盘依赖 live-review/collect.py 和 replay.mjs，策略变更时需一并验证独立复算结果和版本归档。
