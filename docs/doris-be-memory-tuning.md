# Doris BE 内存与 MTMV 刷新 OOM（2026-12-12）

## 1. 现象

17 个 MTMV 重建后（见 `doris-db-rename.md` 第 8 节），`ZTBI_FICO_FIDOC` 每小时的刷新任务
按「隔一次失败」的节奏报：

```
errCode = 2, detailMessage = (192.168.140.57)[MEM_LIMIT_EXCEEDED]
Cancel Top Memory task: TaskId=..., Memory(Used=5.83 GB, Limit=16.00 GB, Peak=10.29 GB).
because process memory used exceed limit. in backend 192.168.140.57,
os physical memory 31.09 GB. process memory used 20.27 GB, limit 20.21 GB,
sys available memory 5.34 GB
```

任务 `RefreshMode=COMPLETE`，每次跑到 `Progress=16.67% (1/6)` 就被杀，DATA2X 侧显示
`mv:ZTBI_FICO_FIDOC` 红色。04:50 / 06:50 / 08:50 失败，03:50 / 05:50 / 07:50 成功（隔次）。

> 缓存调优（第 4 节）后本节现象消失；但 10:10 的自动刷新又因「写入 memtable/flush 占满内存」失败，见第 7 节，最终方案是 `:30` 调度 + 失败自动重试看门狗（第 8 节）。

## 2. 诊断（2026-12-12 09:00–09:30）

| 项 | 值 | 来源 |
| --- | --- | --- |
| 宿主机 | 31.09 GB 物理内存、8 核、无 swap | `free -m` @140.57 |
| BE `mem_limit` | `65%` = 20.21 GB（`IsMutable=false`） | `SHOW BACKEND CONFIG` |
| FE | 同机，`-Xmx8g -Xms4g`，RSS 约 5.8 GB | `ps` |
| BE 空闲 RSS | 9.5 GB（jemalloc allocated 5.7 / resident 6.6，其余约 3 GB 页面缓存） | `ps` + `/metrics` |
| FIDOC 刷新单分区峰值 | 10.27–10.30 GB | `tasks('type'='mv')` 错误信息 |
| 合计 | 9.5 + 10.3 ≈ 19.8–20.3 GB ≈ mem_limit 20.21 GB | — |

结论：**FIDOC 单分区刷新峰值 10.3 GB，加上 BE 常驻 9.5 GB，正好顶到 mem_limit 上限**，
内存仲裁按「最大内存任务」把它杀掉。不是错峰问题——09:07、09:22 在没有其它 MV 刷新、
没有大查询的时段手工 `REFRESH MATERIALIZED VIEW`，仍然在 1/6 处 OOM；也不是简单重启能解决。

FIDOC 是 `FOLLOW_BASE_TABLE / GJAHR` 分区（6 个分区：p_2021…p_2026，共 61.3M 行），
基础表 `fidoc_base` 每小时 `PARTIAL` 刷新后会把 6 个分区都标记为需要刷新，
FIDOC 每次完整重算 6 个分区，每个分区约 10.3 GB 峰值。

## 3. 方案对比（为什么不用调 mem_limit）

| 方案 | 效果 | 代价/风险 |
| --- | --- | --- |
| `mem_limit` 65%→70/75% | 直接多 1.5–3 GB | **要改 be.conf + 重启 BE**；且 FE 同机 `-Xmx8g`，31.09 GB 机上 BE 23.3 + FE 8 ≈ 31 GB，OS 无余量，反而更容易被 OOM killer 杀进程 |
| 降页面缓存上限 | 腾出约 3 GB 常驻，给刷新留出空间 | 要重启 BE（约 36 秒）；页面缓存命中率下降，大表全扫场景影响很小 |
| 错峰/换分钟 | 缓存调优前 09:07/09:22 单跑仍 OOM；调优后单跑可过，但 `:10` 会撞 `:02` 大写入的 flush 积压（第 7 节） | 最终改为 `:30` + 看门狗（第 8 节） |
| 优化 FIDOC 查询/拆 MV | 可能把峰值降到 2–3 GB | 大改动、需要业务确认，暂不做 |

选**降页面缓存**：不改 `mem_limit`，保持 FE/OS 的余量，只是把 BE 自己的可用工作集腾出来。
> **2026-12-12 18:45 修正**：后续实测证明只降缓存不够，最终把 `mem_limit` 提到 70%、`memtable_flush_running_count_limit` 提到 6、`load_process_max_memory_limit_percent` 降到 45%，见第 11 节。

## 4. 实施（2026-12-12 09:43–09:47，已执行）

```bash
CONF=/data/doris/apache-doris-4.1.5-bin-x64-noavx2/be/conf/be.conf
cp -a $CONF $CONF.bak-20261212-0945
echo 'storage_page_cache_limit = 5%' >> $CONF
echo 'row_cache_mem_limit = 5%' >> $CONF
systemctl restart doris-be     # 36 秒后 /api/health = OK
```

前后对比：

| 项 | 改前 | 改后 |
| --- | --- | --- |
| `storage_page_cache_limit` | 20%（默认） | 5% |
| `row_cache_mem_limit` | 20%（默认） | 5% |
| BE jemalloc allocated / resident（重启后空闲） | 5.72 / 6.64 GB | 1.63 / 2.02 GB |
| FIDOC 刷新 | 1/6 处 OOM | **SUCCESS，3m24s（09:44:05–09:47:29）** |

副作用检查：BE 重启的 36 秒内没有新的 DATA2X 同步任务失败（09:36–09:47 共 40 条 run 全部
SUCCEEDED，其中 09:43:09 启动的 ACDOCA 任务耗时从 ~90s 拉长到 3.5 分钟但成功）。

## 5. 相关调整

- FIDOC 的刷新时间从 `:50` 改到 `:10`（`ALTER MATERIALIZED VIEW ... REFRESH AUTO ON SCHEDULE
  EVERY 1 HOUR STARTS "..."`，**4.1.5 支持**，不需要重建 MV），避开 16 个 MV 同时刷新的 `:50` 堆叠；
  10:10 实测又撞上 `:02` AUSP 全量的 flush 积压，最终改到 `:30`（第 7、8 节）。
- `ALTER MATERIALIZED VIEW` 的其它语法限制（实测）：
  - `REFRESH ... STARTS`：可用；
  - `SET (...)`：报 `extraneous input ')'`（注意语法是 `SET ("k"="v")`，多一层括号就废）；
  - `MODIFY`：不支持（`expecting {'REFRESH','RENAME','REPLACE','SET'}`）。


## 6. 稳态与回归验证（2026-12-12 10:02 实测）

- **BE 稳态**（09:50 那轮 16 个 MV 刷新全部结束后）：doris_be RSS 4.4 GB，
jemalloc allocated 3.38 GB / resident 3.80 GB；宿主机 used 10.4 GB、**available 21.4 GB**（改前 available 5.34 GB）。
`mem_limit` 20.21 GB − 4.4 GB ≈ 15.8 GB 余量，FIDOC 单分区峰值 10.3 GB 已能装下。
- **09:50 那轮 MV：16/16 SUCCESS**（含 `fidoc_base` 28.7s、`ZTBI_MM_MATDOC` 82.7s、
`ZTBI_SD_CUSTOMERBALANCE` 79.1s；失败 0 条）。改前 FIDOC 隔次 OOM，整轮刷新会互相挤内存。
- **FIDOC 手工刷新**：09:44:05–09:47:29 SUCCESS，`Progress=100.00% (6/6)`，204s，`RefreshState=SUCCESS`。
- **健康巡检自动收敛**：10:01:38 采样 FIDOC = `NORMAL/green`，`health_alert` 记一条 green（恢复），
`latest_red` 为空（17 张 MV + 68 张表全部绿）。
- FIDOC 调度先改为 `STARTS "2026-12-12 10:10:00"`；10:10 实测失败（第 7 节），最终改为 `STARTS "2026-12-12 11:30:00"`，11:30 自动刷新为回归点。

## 7. 二次定位（10:10 自动刷新仍失败）：写入 memtable/flush 与刷新抢内存（2026-12-12 10:10）

缓存调优后，`:10` 的调度刷新 FAILED，0/6，27 秒，但错误形态和之前不同：查询自己只用了 4.54 GB，
却连 14.65 MB 都预留不到。

```
[MEM_LIMIT_EXCEEDED]Query 5dac960ef26d4a77-880f22360e6b7912 process memory is exceeded,
and there is no cache now. And could not find task to spill, disable reserve memory and resume it.
Query memory usage: 4.54 GB, limit: 16.00 GB, reserved size: 0, try to reserve: 14.65 MB,
wg info: WorkloadGroup[... name=wg_mv ...]
```

BE 日志同一时刻的证据（`be.INFO`）：

```
memtable_memory_limiter.cpp:343] reached hard limit, load mem: 14.32 GB, memtable writers num: 8,
  active: 719.31 MB, queue: 0, flush: 13.62 GB
memtable_memory_limiter.cpp:212] timeout when waiting for memory hard limit end, try again
daemon.cpp:232] process memory used 16.09 → 16.45 → 16.82 GB, limit 20.21 GB, soft limit 19.20 GB
```

- 刷新请求本身是 `query type: LOAD`（`vtablet_writer_v2.cpp:191] init olap tablet sink, load_id=..., num senders: 4`），
  即「SELECT + 写 MV 表」；
- 真正吃满内存的是 DATA2X 写入产生的 memtable：`load mem 14.32 GB`，其中 13.62 GB 在排队 flush；
- 当天 `:02` 有一个 8,218,246 行的 AUSP 全量、`:11` 一个 3,537,895 行的 VBPA；`/data` 在
  HDD（`sda`，`ROTA=1`）上，8.2M 行写完要 8 分钟以上才落盘，memtable 一直占 10+ GB，正好覆盖 `:10`；
- 进程内存序列（09:53–10:10，`daemon.cpp:232`）：09:53:34 18.41（09:50 MV 波次写盘）→ 09:53:46 5.38
  → 09:55:35 7.93 → 10:00:20 3.24 → 10:06:53 5.82 → 10:10:04 10.21 → 10:10:14 14.93 → 10:10:27
  19.33/19.40 → 10:10:36 5.24。10:10 当分钟写入只有 12 万行，说明内存是更早任务的 flush 积压，不是当下任务。

结论：单 BE 31.09 GB 的机器，每小时要吞约 3 亿行写入 + 17 个 MV 刷新，FIDOC 的 10.3 GB 峰值与写入
memtable 的 13–14 GB 无法同时放下；固定分钟只能降低概率，不能消除。

## 8. 最终方案：`:30` 调度 + 失败自动重试看门狗（2026-12-12 10:20）

1）调度从 `:10` 改到 `:30`：`:02` AUSP 全量 + `:11` VBPA 全量的 flush 积压到 `:10` 才消化，
`:30` 处在两个大写入点之间，又早于 `:50` 的 16 MV 自动波次：

```sql
ALTER MATERIALIZED VIEW SAPDATA.ZTBI_FICO_FIDOC REFRESH AUTO ON SCHEDULE EVERY 1 HOUR
  STARTS '2026-12-12 11:30:00';
```

`SHOW` 确认 `RefreshInfo` = `BUILD IMMEDIATE REFRESH AUTO ON SCHEDULE EVERY 1 HOUR STARTS "2026-12-12 11:30:00"`。

2）看门狗 `/usr/local/bin/mv_refresh_watchdog.sh` + root crontab `*/10 * * * *`：
当 `RefreshState != SUCCESS`、没有 RUNNING/PENDING task、且 `doris_be` RSS ≤ 9216 MB 时执行
`REFRESH MATERIALIZED VIEW SAPDATA.ZTBI_FICO_FIDOC AUTO`；RSS 高就跳过等下一轮。
日志 `/var/log/mv_refresh_watchdog.log`，仓库副本 `data2x/tools/doris_mv_refresh_watchdog.sh`。

实测：10:10 失败 → 10:20:23 看门狗触发（`state=FAIL rss=5187MB`）→ 10:20:23–10:23:29
**SUCCESS 186s，100.00% (6/6)**。

3）2026-12-12 11:30 首次按新调度自动刷新（验证 `:30` 是否成立）：

| 项目 | 实测 |
| --- | --- |
| tasks 记录 | `11:30:01 SUCCESS`，COMPLETE，`100.00% (6/6)`，DurationMs=182357（182 s） |
| RefreshState | SUCCESS |
| 看门狗日志 | 无新增触发（仍只有 10:20:23 那次重试） |
| BE RSS（11:24–11:34，20 s 采样） | 平静 4.2–4.5 GB；刷新期间 11:30:02 6.3 GB → 11:31:03 **19.80 GB 峰值** → 11:32–11:33 回落到 10.6–11.9 GB |
| DATA2X 健康样本 | 10:47 / 11:02 / 11:17 / 11:32 连续 `NORMAL/green`，`LATEST_RED=0` |

结论：`:30` 成立（182 s 完成，比 10:20 的 186 s 略快）。但峰值 RSS 到过 19.80 GB（limit 20.21 GB），
余量只剩约 400 MB——这套方案是「大概率成功 + 失败兜底」，不是绝对安全；要根治仍是降写入量（见第 1 节根因）。

注意：调度本身失败仍会在 DATA2X 健康巡检留一次红样本（15 分钟采样），看门狗重试成功后下一轮变绿；
要把红样本概率压到最低，`:30` 与看门狗必须同时存在。

## 9. 回滚
> 09:43 缓存调优的回滚命令如下；**18:45 那版配置（mem_limit 70% / flush 6 / load 45%）的回滚见第 11.6 节**。

```bash
cp -a /data/doris/apache-doris-4.1.5-bin-x64-noavx2/be/conf/be.conf.bak-20261212-0945 \
      /data/doris/apache-doris-4.1.5-bin-x64-noavx2/be/conf/be.conf
systemctl restart doris-be
```

若后续 BI 反馈查询变慢，可把 `storage_page_cache_limit` 调到 10%（内存账：BE 常驻约 7 GB +
FIDOC 峰值 10.3 GB = 17.3 GB < 20.21 GB，仍然安全），但不要回到 20%。

## 10. 自查命令

```sql
-- 配置
SHOW BACKEND CONFIG;                       -- 看 mem_limit / storage_page_cache_limit / row_cache_mem_limit
-- 刷新失败原因
SELECT CreateTime, MvName, Status, RefreshMode, ErrorMsg, Progress
FROM tasks('type'='mv') WHERE Status='FAILED' ORDER BY CreateTime DESC LIMIT 10;
-- 分区与状态
SELECT Name, RefreshState, MvPartitionInfo FROM mv_infos('database'='SAPDATA');
```

BE 内存实时值：`curl -s http://192.168.140.57:8040/metrics | grep jemalloc`。

看门狗与 FIDOC 刷新历史：

```bash
tail -20 /var/log/mv_refresh_watchdog.log
crontab -l | grep mv_refresh_watchdog
```

```sql
SELECT CreateTime, Status, RefreshMode, Progress, DurationMs FROM tasks('type'='mv')
WHERE MvName='ZTBI_FICO_FIDOC' ORDER BY CreateTime DESC LIMIT 5;
## 11. 最终配置：mem_limit 70% + flush 并发 6 + load 上限 45%（2026-12-12 18:45）

### 11.1 为什么第 3 节的结论要修正

09:43 只降页面缓存后，问题并没有消失：`:30` 的整点自动刷新仍有一半概率失败（12:30、13:30、13:40、13:50、14:30、16:30 FAILED，都是 `1/6` 处 60–85 秒被杀；`:40` 看门狗重试基本成功）。
说明瓶颈不在「缓存常驻占用」，而在**单分区 insert 的 memtable 峰值 + flush 排队**：

- 16:30 失败那一轮进程内存从 4.85 GB 一路爬到 20.22 GB（limit 20.21 GB）被杀；18:30 成功那轮也爬到 19.23 GB，只差约 1 GB——成功与失败都在极限附近。
- 同刻 BE 日志：`memtable_memory_limiter.cpp:343] reached hard limit, load mem: 10.19 GB, memtable writers num: 8, active: 1.08 GB, queue: 0, flush: 9.11 GB`，随后 `timeout when waiting for memory hard limit end, try again`。
- `load_process_max_memory_limit_percent=50` → load 侧硬上限 ≈ 50% × 20.21 = 10.1 GB，日志里的 10.19 GB 正好撞线；而 `memtable_flush_running_count_limit=2` 只允许 2 个 flush 并发，8.2M 行级写入在 HDD 上落盘慢，flush 排队涨到 9–13.6 GB。
- 18:40 单分区测试 `REFRESH MATERIALIZED VIEW SAPDATA.ZTBI_FICO_FIDOC PARTITION(p_2026)` **FAILED**（0/1，23.6 s，同样 20.24 GB 被杀）→ 单分区就要约 20 GB，不是「6 个分区叠加」；分区是 `refresh_partition_num` 默认 1、逐区 insert 执行的（`SHOW PARTITIONS` 的 `LastConsistencyCheckTime` 每区相差 20–30 秒可证）。

### 11.2 量化账

| 项 | 数值 | 来源 |
| --- | --- | --- |
| 单分区体量 | p_2026 约 12.0M 行 × 61 列（未压缩内存态 ≈ 10 GB memtable） | `SHOW PARTITIONS` + `load mem` 日志 |
| load 硬上限（旧） | 50% × 20.21 ≈ 10.1 GB | `SHOW BACKEND CONFIG` |
| flush 并发（旧） | 2 | 同上，`IsMutable=true` 但 4.1.5 无运行时改配置接口 |
| flush 排队峰值 | 9.11–13.62 GB | `memtable_memory_limiter.cpp:343` |
| 进程峰值 | 16:30 失败 20.22 GB / 18:30 成功 19.23 GB | `daemon.cpp:232` |
| mem_limit（旧） | 65% = 20.21 GB | `SHOW BACKEND CONFIG` |

### 11.3 变更（已执行，生产 192.168.140.57）

| 参数 | 改前 | 改后 | 理由 |
| --- | --- | --- | --- |
| `mem_limit` | 65%（20.21 GB） | **70%（21.76 GB）** | 给峰值多 1.5 GB，宿主机仍留约 2.9 GB |
| `memtable_flush_running_count_limit` | 2 | **6** | flush 并发 ×3，积压更快释放 |
| `load_process_max_memory_limit_percent` | 50（≈10.1 GB） | **45（≈9.8 GB）** | 压住 memtable 硬上限，避免和查询抢总量 |
| `storage_page_cache_limit` / `row_cache_mem_limit` | 5% / 5% | 不变 | 09:43 已调 |

```bash
CONF=/data/doris/apache-doris-4.1.5-bin-x64-noavx2/be/conf/be.conf
cp -a $CONF $CONF.bak-20261212-184551        # 备份 5425 B
# 用 grep -vE '^(mem_limit|memtable_flush_running_count_limit|load_process_max_memory_limit_percent)[[:space:]]*=' 去重后重写这 3 行
systemctl restart doris-be                     # 约 30 秒后 /api/health 恢复 OK
```

- 重启后 `SHOW BACKEND CONFIG` 确认：`mem_limit=70%`（IsMutable=false）、`memtable_flush_running_count_limit=6`（true）、`load_process_max_memory_limit_percent=45`、`storage_page_cache_limit=5%`。
- 重启副作用：18:35 起 32 条 DATA2X run **全部 SUCCEEDED，无失败**；BE RSS 从 1.68 GB 起，约 90 秒回到 3.67 GB。

> 4.1.5 没有运行时改 BE 配置的通道（实测：`ADMIN SET BACKEND CONFIG` / `ADMIN SET ALL BACKENDS CONFIG` / `ALTER SYSTEM SET BACKEND CONFIG` 全语法错误，`SET GLOBAL` 报 Unknown system variable；BE HTTP `/api/show_config` 可读、`/api/update_config` 404）→ 只能改 `be.conf` 再重启。

### 11.4 验证（新配置下实测）

| 操作 | 结果 | 峰值进程内存 |
| --- | --- | --- |
| `REFRESH ... PARTITION(p_2026)`（18:40 旧配置对照） | **FAILED** 0/1，23.6 s | 20.24 GB（被杀） |
| `REFRESH ... PARTITION(p_2026)`（18:47 新配置） | **SUCCESS，27.1 s** | **15.48 GB**（limit 21.76） |
| `REFRESH ... AUTO`（剩 5 个 stale 分区） | **SUCCESS，127.2 s，`100.00% (5/5)`** | **14.85 GB**（余量约 6.9 GB） |

结论：同一份 SQL、同一个分区，改前 20.24 GB 被杀，改后 15.48 GB 通过；5 分区刷新 127 秒、峰值 14.85 GB，距上限还有约 6.9 GB。

### 11.5 风险与边界

- 宿主机 31.09 GB：BE 21.76 GB（mem_limit）+ FE RSS 约 5.8 GB（`-Xmx8g`，实际堆 2.3 GB）+ OS/页缓存，余量不大。**不要继续把 mem_limit 往上推**（75% = 23.3 GB 就会挤压 OS）。
- 真正的放大器是「12M 行 × 61 列、30 多个 JOIN 的单分区 insert」；`refresh_partition_num` 只控制拆成几条 insert，**不会降低单条峰值**。根治仍建议：降写入频率/做真增量，或把 FIDOC 按年份拆成多个 MV。
- 看门狗保留：即便本次调优，`:30` 偶发失败仍会发生，`*/10` 的自动重试负责兜底（见第 8 节）。

### 11.6 回滚

```bash
cp -a /data/doris/apache-doris-4.1.5-bin-x64-noavx2/be/conf/be.conf.bak-20261212-184551 \
      /data/doris/apache-doris-4.1.5-bin-x64-noavx2/be/conf/be.conf
systemctl restart doris-be
```

回滚即回到 09:43 那版（mem_limit 65%、flush 并发 2、load 上限 50%），FIDOC 会重新变成「一半概率失败 + 看门狗兜底」。
## 12. 2026-12-12 19:30 新配置下首次自动刷新（实测）

| 项目 | 实测 |
| --- | --- |
| tasks 记录 | `19:30:01 SUCCESS`，COMPLETE，`100.00% (6/6)`，DurationMs=170999（171 s） |
| RefreshState | SUCCESS |
| 看门狗 | 无新增触发（日志仍停在 16:40:01） |
| BE 进程峰值 | **21.08 GB**（软限 20.67 GB、硬限 21.76 GB，余量约 0.68 GB） |
| memtable 硬限事件 | 19:30–19:33 共 22 次 `reached hard limit`，load mem 9.8–10.9 GB、flush 9.1–10.2 GB |
| 内存等待 | 19:30:27 `waited 3s376ms for memtable memory limit`（写侧被限流后继续） |
| DATA2X 健康 | 19:32:56 采样 `green`，`LATEST_RED=0`（17 MV + 68 表全绿） |

对比改前同一时刻（16:30）的结局：进程爬到 20.22 GB 被硬限 20.21 GB 杀掉；改后 19:30 爬到 21.08 GB，
在 21.76 GB 硬限内通过——提高的 1.55 GB 上限 + flush 并发 6 共同起作用。

后续 **20:30 那轮自动刷新同样 SUCCESS**：`100.00% (6/6)`，DurationMs=238461（238 s，比 19:30 慢 67 s，因为写侧等待变多），
进程峰值 **20.78 GB**（硬限 21.76，余量约 0.98 GB），期间 49 次 `reached hard limit` 等待，看门狗未触发，
DATA2X 20:33:41 采样 `green`、`LATEST_RED=0`。连续两轮自动刷新成功，但峰值仍在硬限 95% 以上。

### 12.1 剩余风险与后续建议

峰值 21.08 / 21.76 = **97%**，余量只有 0.68 GB，仍属「大概率成功 + 看门狗兜底」，不是根治。按收益排序：

1. **给 FIDOC 只刷当前年分区**（推荐）：改成 `REFRESH MANUAL` + cron 调 `REFRESH MATERIALIZED VIEW … PARTITION(p_2026)`，
   单分区实测峰值只有 **15.48 GB**（余量 6.3 GB），历史分区（p_2021–p_2025）低频全刷。代价：旧年度补录数据的可见延迟。
2. **降低每小时全量重灌的写入量**：AUSP（`:02`，8,218,246 行/次）和 VBPA（`:11`，3,537,895 行/次）是全量重灌，
   改成 4 小时一次可把这两处写入降 75%，flush 积压随之下降；`:30` 前后的内存环境会明显变好。
3. 继续调 `load_process_max_memory_limit_percent` 45→40（memtable 上限 9.8→8.7 GB），峰值可压到约 19.8 GB，
   代价是刷新变慢（写侧等待更多）。需再重启一次 BE。
4. 不推荐把 `mem_limit` 再提到 75%（23.3 GB）：FE 同机 RSS 5.8 GB，OS 余量会被挤到 2 GB 以内。
5. 长期：加 BE 节点或换 SSD（`/data` 现在是 `sda` HDD，`ROTA=1`，flush 落盘慢是排队根因之一）。
```
