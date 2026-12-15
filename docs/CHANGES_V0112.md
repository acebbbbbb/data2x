# v0.11.2（2026-12-08）

## 1. 调度频率统一到每小时

按用户要求：**除 `ZTBI_FICO_INVENTORY` 外，所有任务与所有物化视图都改成每小时一次**。

### DATA2X 任务（140.59）

| 任务 | 名称（已同步改） | 原 cron | 新 cron |
|---|---|---|---|
| #166 增量·BSEG | 增量·BSEG（昨天起，每小时 41 分） | `*/15` | `41 * * * *` |
| #168 增量·ACDOCA | 增量·ACDOCA（本月期间，每小时 43 分） | `*/15` | `43 * * * *` |
| #188 底表·KNVV | 底表·KNVV（每小时 45 分全量） | `25,55` | `45 * * * *` |
| #190 底表·ZTSD_BP_EXT | 底表·ZTSD_BP_EXT（每小时 47 分全量） | `29,59` | `47 * * * *` |
| #192 底表·CDHDR | 底表·CDHDR（UDATE 日增量，每小时 49 分） | `3,33` | `49 * * * *` |
| #201 底表·MATDOC | 底表·MATDOC（BUDAT 日增量，每小时 51 分） | `1,36` | `51 * * * *` |
| #167 增量·ZTMM31 | 增量·ZTMM31（昨天起，每小时 53 分） | `0 12,20 * * *` | `53 * * * *` |
| #193 KNVP 表同步 | KNVP 表同步（每小时 57 分） | `5 3 * * *` | `57 * * * *` |

**故意没改的三个重任务**（改每小时没有收益，只会占满源库连接）：

| 任务 | cron | 原因 |
|---|---|---|
| #171 年扫·BSEG | `10 3 * * *` | 一次扫全年 6,500 万行 |
| #172 年扫·ACDOCA | `40 3 * * *` | 同上 |
| #191 PRCD_ELEMENTS 全量 | `20 3 * * *` | 一次 4,880 万行、30–40 分钟、近 10 GB 内存 |

### Doris 物化视图（140.57）

Doris 4.1.5 **不支持** `ALTER MATERIALIZED VIEW ... ON SCHEDULE`（实测报 `mismatched input 'ON' expecting {'REFRESH','RENAME','REPLACE','SET'}`），
所以采用「暂停原生调度 + 主机 cron 串行刷新」：

- `PAUSE MATERIALIZED VIEW JOB ON warehouses.<mv>`：16 个 MV 的原生作业全部 PAUSED；
  `ZTBI_FICO_INVENTORY` 保持 RUNNING（它本来就是 `EVERY 1 HOUR`，且单次约 18 分钟，是耗时最大的一个）。
- 新增 `/usr/local/bin/d2x-mv-hourly.sh`（仓库内留了一份副本：`data2x/data/d2x-mv-hourly.sh`），
  `/etc/cron.d/d2x-mv-hourly` 每小时 `3 * * * *` 执行，日志 `/var/log/d2x-mv-hourly.log`。
- 脚本要点（都是踩坑换来的）：
  - **串行**：每个 MV 提交 `REFRESH ... COMPLETE` 后轮询 `tasks("type"="mv")` 到 SUCCESS/FAILED 才下一个，
    间隔 20 秒；失败重试 3 次（间隔 90/150 秒）。一次性全提交会让 16 个刷新同时排队抢内存。
  - **内存闸门**：每个 MV 开始前读 BE `/metrics` 的 `doris_be_memory_allocated_bytes`，
    超过 12 GB 就等（最多 10 分钟）。`fidoc_base` 刷新后 BE 有一段时间仍占用内存，
    紧接着刷 `ZTBI_FICO_FIDOC` 会报 `MEM_LIMIT_EXCEEDED ... try to reserve 10–30 MB`。
  - 顺序按“重→轻”：`fidoc_base → MATDOC → CUSTOMERBALANCE → BILLING → SALES → SOPRICING → FIDOC → …`。
  - 一轮实测约 14 分钟（fidoc_base 90 s、MATDOC 90 s、CUSTOMERBALANCE 60 s、FIDOC 130 s，其余 10–40 s）。

## 2. 修掉一个会让整条流水线卡死的 bug

2026-12-08 10:17 的 `底表·VBRP` 运行（#3009）卡了 **1 小时 47 分钟**：
spool 目录里停在 `p000000000311..314`（33 MB 未上传），进程无 CPU、无 HANA 连接，
而它一直占着「源库#6 → warehouses」这唯一一个 gate，于是**之后所有任务全部被跳过**（日志里成片的
`本轮跳过：源库#6 → warehouses 正被 run #3009 占用`）。

根因：`engine/native.rs` 的 reader 用 `SyncSender::send` 往有界通道塞分片（阻塞式），
当所有 uploader 线程因 `stream_load` 失败退出后，通道满了就再也没有接收方，
reader 永久阻塞 → run 永远 RUNNING → gate 永不释放。

修复：
- 新增 `send_cancellable()`：用 `try_send` + 50 ms 轮询，**每次循环检查 cancel 与“存活 uploader 数”**，
  归零就报「上传线程已全部退出（…），停止读取以免卡死」；`SyncSender::send` 的 3 处调用全部替换。
- 新增 `AliveGuard`（`Arc<AtomicUsize>` 计数，线程退出即减一）。
- `POST /api/runs/{id}/stop` 增加原生引擎强制停止：直接 `state.native.cancel(run_table_id)` 并
  把 `run_table` 标 STOPPED（之前只改 `run` 表，原生 run 的线程收不到信号，`stopped_jobs` 恒为 0）。
- 回归测试 3 个：`send_aborts_when_all_uploaders_died`、`send_aborts_on_cancel`、`send_succeeds_with_live_receiver`。

线上验证（140.59，v0.11.2）：
- 手动触发 #201 后 5 秒 `POST /api/runs/3020/stop` → `stopped_jobs: 1`，run #3020 `STOPPED`；
- 紧接着触发 #193 → 立刻拿到 gate 并 `SUCCEEDED`（run #3021），说明 gate 已释放。

## 3. 门禁

```
cargo fmt --all -- --check                       干净
cargo clippy -p data2x-server --all-targets --offline -- -D warnings   0 警告
cargo test -p data2x-server --lib                133 passed / 0 failed
TAG=0.11.2 bash docker/build_linux.sh            离线编译 + overlay 镜像 1.02 GB
```

部署：`C:/Python313/python.exe docker/release_14059.py --tag 0.11.2 --no-build --skip-frontend`，
上线后 `/api/health` = `{"version":"0.11.2","db":"ok"}`。

## 4. 环境备注

- Doris 主机已从 15.36 GB / 4 核升级为 **31.8 GB / 8 核**；BE 按 65% 取到约 20.7 GB，
  workload group `memory_limit = 21,698,501,427 B`（21.7 GB）。
- `fe.conf`：`job_mtmv_task_consumer_thread_num = 1`（MV 刷新串行，避免两个重 MV 并发撞内存）。
- `enable_spill = true`，并用 `/etc/systemd/system/doris.service.d/spill.conf` 的 `ExecStartPost`
  在每次重启后自动重新打开。