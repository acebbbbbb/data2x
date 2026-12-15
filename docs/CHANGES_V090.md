# v0.9.0 变更说明（P0–P2 一次做完）

> 目标：把「数据中台差距评估」里点名、且**现在这套架构就能补**的部分一次补齐。
> 判断标准不是「有没有这个词」，而是「补上之后运维明天少踩哪个坑」。

## 0. 一句话结论

| 能力 | 之前 | 现在 |
| --- | --- | --- |
| 可观测 | 只能翻运行历史 | 每分钟采样进 SQLite，首页折线 + `/metrics` + 阈值告警 |
| 备份 | 靠手工拷 `.db`（WAL 下拷出来可能是半截） | 每日 02:30 `VACUUM INTO` 快照 + 完整性校验 + 14 份轮转 |
| 任务依赖 | 只能靠 cron 时间错开 | `job_dep` 表 + 触发前检查（上游未成功则跳过）+ 下游级联 |
| 权限 | 只有 admin/editor/viewer 三个角色名 | 表级授权（viewer 默认拒）+ 列级脱敏 + 探针对 viewer 关闭 |
| 资产目录 | 表名只散落在任务里 | 自动发现 + 分层/负责人/敏感级/描述/标签 + 关联任务/指标/质量 |
| 对外接口网关 | 每分钟次数限制 | 每 Key QPS（令牌桶，429 + `Retry-After`）+ 每日配额 + 用量曲线 |

数据库新增 9 张表，`ensure_columns` 18 → 20 项；不引入任何新依赖（`Cargo.toml` 未变），
Rust 侧仍是单二进制；前端只加页面，不引图表库。

## 1. 轻量可观测（为什么不用 Prometheus）

Prometheus + Grafana 是「多实例、多语言、要多团队共用」时的正确答案；这里是
**单机、单进程、十来个指标**，装一套 TSDB 只会多两个要维护的进程和 350–500 MB 内存。

我们只保留它最有价值的一半能力：**指标格式**。`GET /metrics` 输出标准 Prometheus 文本，
以后真要接采集器，改一行抓取配置即可；现在则由内置采集器写 SQLite、前端直接画。

- 表：`stat_sample`（分钟级，7 天）、`stat_hour`（小时聚合，180 天）、`stat_rule`（阈值规则）
- 采集：`engine/stats.rs`，调度循环每轮调用，内部 60 秒节流
- 指标：`proc.rss_mb` `proc.cpu_pct` `host.load1` `host.mem_avail_mb` `run.running`
  `run.queued` `sync.rows_total` `sync.fail_1h` `hana.pool_idle`
- 接口：`GET /api/stats/overview`、`/api/stats/series`、`/api/stats/top`、
  `/api/stats/rules`（CRUD）、`GET /metrics`
- 规则：`metric` 在 `for_secs` 窗口内**全部**满足 `op`/`threshold` 才推，`cooldown` 内不重复推

## 2. 备份

- `engine/backup.rs`：`VACUUM INTO '<data>/backups/data2x-YYYYMMDD-HHMMSS.db'`，
  同时拷 `.d2xkey`；用新连接跑 `PRAGMA integrity_check`，`ok` 才算成功
- 轮转：保留最近 14 份自动备份；每月 1 号那份额外留 3 个月
- 接口：`POST /api/system/backup`、`GET /api/system/backups`、
  `GET /api/system/backup/{name}`、`DELETE /api/system/backup/{name}`（均限 admin）
- 每日 02:30 自动触发（`boot` → `scheduler::tick` → `backup::tick`，同一天只跑一次）

## 3. 任务依赖

- 表：`job_dep(job_id, depends_on, lookback)`
- 语义：**软依赖**。上游在 `lookback` 秒内有 `SUCCEEDED` 的 run 就放行，不要求等本轮 run id；
  好处是上游偶发失败不会把下游永久卡死，同时挡住「上游没跑完下游抢跑」
- 接口：`GET|PUT /api/jobs/{id}/deps`、`POST /api/jobs/{id}/run-downstream`、`GET /api/job-graph`
- 写入时做环检测（返回具体环路径），上限 20 条上游

## 4. 权限与脱敏

- 表：`perm`、`column_mask`
- 角色语义：`admin` 全放行；`editor` 默认可读全库、写需显式授权；`viewer` **默认拒绝**，
  只有 `perm` 里显式的 `read` 才能读
- 脱敏：`full` / `phone`（保留前 3 后 4）/ `id`（保留前 2 后 2）/ `amount`（置 0）/
  `hash`（FNV-1a 伪匿名，不是加密）
- 强制点：指标查询（`/api/metrics/{id}/query` 按 `model` 的表判权限 + 结果列打码）；
  诊断探针 `/api/probe/*` 对 viewer 直接 403（能跑任意只读 SQL 等于全库读）
- 接口：`GET/PUT /api/perms`、`GET /api/perms/me`

## 5. 资产目录

- 表：`catalog`（conn_id/schema/tbl/layer/owner/sensitivity/description/tags）
- 发现：只从 `job_table` + `job` 反推（**不连 HANA/Doris 扫库**——部署环境不一定连得通，也慢），
  Doris 侧按表名前缀推断 `ods/dwd/dws/ads`，人工填的字段不会被覆盖
- 接口：`GET /api/catalog`、`GET /api/catalog/tree`、`GET|PUT /api/catalog/{conn}/{schema}/{tbl}`、
  `POST /api/catalog/refresh`

## 6. 对外接口网关

- `api_key` 新增 `qps`（每秒，令牌桶，突发 2×）、`quota_per_day`（每日，0=不限）
- 超限返回 **429** + `Retry-After`；日配额先计数再判（被拒的请求也计数，防止靠拒请求白嫖）
- 表：`api_quota(key_id, day, used)`
- 接口：`GET /api/keys/{id}/usage?days=7`、`PUT /api/keys/{id}`（可改配额/有效期的字段级更新）

## 7. 明确没做（连同原因）

| 没做 | 为什么 |
| --- | --- |
| 审计（audit_log） | 用户明确说不做；真要做应放在网关层统一记，不要在业务 handler 里撒点 |
| CDC / SLT | HANA 生产只读，没有 SLT 授权；CDHDR 只覆盖新建单 6–9% |
| 多 BE / 副本 | 需要第二台机器，不是代码能解决的 |
| Prometheus / Grafana | 见第 1 节，单实例不需要 |
| 分布式限流 | 多进程部署时各自限流（总量≈进程数×配额）；精确计数要 Redis，当前不值得 |

## 8. 升级注意

- 老库直接升级即可：`ensure_columns` 会补 `api_key.qps` / `api_key.quota_per_day`，
  SCHEMA 里 9 张新表 `CREATE TABLE IF NOT EXISTS` 自动建
- 默认 `admin/admin` 首次启动会建出来，**上线第一件事是改口令**
- `DATA2X_AUTH=off` 时权限检查也跳过（本地联调方便），但 `/api/perms` 仍可读写配置