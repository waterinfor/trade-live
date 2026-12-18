# WSL 本地 BTC 模拟盘

此目录对应本机的 trade-live 与相邻 trade-live-execution 两个目录。BTC 模拟执行由 trade-live-execution@btc8h.service 消费，使用 EMA 80/100、0.35% 缓冲和 0.001 BTC（10 张）。保留 btc15 信号定时器供测试网使用。两个模拟执行器共用同一 BTC 账本，不能同时启用。

## 2026-12-18 一次性迁移记录

- 备份三个 SQLite 数据库并运行 quick_check，保存旧版脚本、看板文件和单元文件。核对原仓位、未完成订单和最新 15m 决策。
- 将本仓库 resident/signal.mjs 复制到 WSL resident/paper8-signal.mjs，将 seed-btc8h.mjs 复制到 demos 下并用 Node 24 执行。用 4h 校验 800 根历史 8h K 线，用 1m 校验最后一根。承接原现金和仓位，按最后完整 8h 收盘价估值，不补单。
- 在 WSL trade-live 根目录用 Python 3 执行本仓库中的 configure-paper.py。它从本机 10 张版本生成独立脚本，保留本机费用设置，扩展执行器数据源及看板。此脚本针对迁移前版本，仅运行一次。
- 重新加载用户级 systemd，停用 trade-live-execution@btc15.service。再次确认持仓一致后，启用 trade-live-btc8h.timer 和 trade-live-execution@btc8h.service，重启本地看板。核对 /api/execution/summary 的五行 aligned、成交笔数以及新执行器检查点。
- 每分钟第 8 秒检查一次，仅在出现新完整 8h K 线后决策。15m 历史成交及固定 180 天回测在看板单独查看。

回退时先停用 8h 执行器及定时器。若旧信号与当前账本不一致，直接启动旧执行器会产生调仓。不要用旧备份覆盖仍在更新的共用账本。
