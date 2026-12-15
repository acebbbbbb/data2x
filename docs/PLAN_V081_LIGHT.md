# DATA2X v0.8.1 轻量化补齐方案（可观测 / 备份 / DAG / 权限 / 资产目录 / 网关）

> 前提：不引入任何常驻新组件（不装 Prometheus、不装 Grafana、不装 Kafka、不装 TSDB），
> 全部能力长在现有的 `data2x` 单二进制 + SQLite + axum 里，复用已有的调度 tick、通知渠道、前端页面。
> 目标机器：Doris 单机 4C/16G（FE 3G 堆 + BE 60% ≈ 9.2G），DATA2X 容器本身 < 200MB RSS。

---

## 0. 为什么不上 Prometheus / Grafana

| 方案 | 常驻进程 | 额外内存 | 额外磁盘 | 投入 | 适配度 |
| --- | --- | ---: | ---: | --- | --- |
| Prometheus + node_exporter + Grafana | 3 | 350–500 MB | 5 GB+（15s 采集 30 天） | 2–3 天搭建 + 长期维护 | 为多机集群设计，单机是浪费 |
| VictoriaMetrics（单二进制）+ 自带 vmui | 1 | 50–80 MB | 200 MB | 1–2 天 | 轻，但仍是新组件，要人盯 |
| **内置指标 + SQLite 分钟级滚动 + 自带看板（本方案）** | **0** | **< 5 MB** | **~2.5 MB/7 天** | **2–3 天** | 与现有 Dashboard 同源，零运维 |
| 只看日志（journalctl + grep） | 0 | 0 | 0 | 0 | 没有趋势，等于没有 |

关键判断：Prometheus 的价值在「多实例 + 长期趋势 + 告警生态」。你现在是**单实例**，
所以它的成本全是负的；你需要的是「**过去 7 天每秒多少行、哪个任务变慢了、内存有没有爬坡**」，
这些用一张分钟粒度的 SQLite 表就够了，而且前端本来就有 Dashboard 页。

---

## 1. P0-A 轻量可观测（2–3 天）

### 1.1 数据模型

```sql
CREATE TABLE IF NOT EXISTS stat_sample (
  ts    INTEGER NOT NULL,           -- unix 秒（对齐到分钟）
  name  TEXT    NOT NULL,           -- 指标名，如 proc.rss_mb
  label TEXT    NOT NULL DEFAULT '',-- 维度，如 job:166 / table:BSEG
  value REAL    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stat_name_ts ON stat_sample(name, ts);
CREATE INDEX IF NOT EXISTS idx_stat_ts ON stat_sample(ts);

CREATE TABLE IF NOT EXISTS stat_rule (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,            -- 规则名
  metric      TEXT NOT NULL,            -- 指标名
  label       TEXT NOT NULL DEFAULT '', -- 只匹配某维度，空=全部
  op          TEXT NOT NULL,            -- gt lt
  threshold   REAL NOT NULL,
  for_secs    INTEGER NOT NULL DEFAULT 300,   -- 持续多久才告警
  cooldown    INTEGER NOT NULL DEFAULT 3600,  -- 告警冷却
  channels    TEXT NOT NULL DEFAULT '',       -- 通知渠道 id，逗号分隔；空=默认
  enabled     INTEGER NOT NULL DEFAULT 1,
  last_fired  INTEGER NOT NULL DEFAULT 0,
  message     TEXT NOT NULL DEFAULT ''        -- 告警文案模板
);
```

### 1.2 采集点（全部在现有 `scheduler::tick()` 里，60 秒一次）

用 `static LAST_STAT: AtomicI64` 做节流，tick 本来就是 15 秒一轮，改成「每分钟执行一次」。

| 指标 | 来源 | 成本 |
| --- | --- | --- |
| `proc.rss_mb` / `proc.cpu_pct` | `/proc/self/statm` + `/proc/self/stat` | 读 2 个小文件 |
| `host.load1` / `host.mem_avail_mb` / `host.disk_free_gb` | `/proc/loadavg`、`/proc/meminfo`、`statvfs` | 读 3 个小文件 |
| `run.running` / `run.queued` | 内存里的 `running` 集合 + `Gate` 等待数 | 已有 |
| `job.duration_p95_ms` / `job.fail_total` | **不采样**，查询时从 `run` 表算 | 0 |
| `sync.rows_total` | `run_table.rows` 增量 | 1 条 SQL |
| `hana.pool_idle` | 已实现的 `meta::hana::idle_len()` | 0 |
| `doris.be_mem_mb` / `doris.be_alive` | `SHOW BACKENDS`（现成的裸 TCP 客户端） | 1 次 HTTP，可 5 分钟一次 |
| `mv.fail_total` | `tasks("type"="mv")` 当天失败数 | 1 次 MySQL 协议查询，5 分钟一次 |

写入：每分钟约 12 行 × 1440 分钟 ≈ **17,000 行/天、约 350 KB/天**。
保留策略：原始分钟数据保留 **7 天**，每小时聚合一条到 `stat_hour` 保留 **180 天**（再省 10 倍）。
清理放在同一个 tick 里，一次 `DELETE WHERE ts < now-7d`。

### 1.3 接口

```
GET  /api/stats/overview                 # 首页卡片：今日成功/失败、行数、平均耗时、内存/磁盘
GET  /api/stats/series?name=&label=&from=&to=&step=60
GET  /api/stats/top?by=slow|fail&days=7  # 最慢/最易失败的任务 TOP10
GET/POST/PUT/DELETE /api/stats/rules     # 告警规则 CRUD
GET  /metrics                            # Prometheus 文本格式（可选，token 保护）
```

`/metrics` 输出示例（只有 30 行代码，`text/plain; version=0.0.4`）：

```
# HELP d2x_run_running 正在运行的同步任务数
# TYPE d2x_run_running gauge
d2x_run_running 2
# TYPE d2x_proc_rss_mb gauge
d2x_proc_rss_mb 143.2
# TYPE d2x_sync_rows_total counter
d2x_sync_rows_total{table="BSEG"} 21943430
```

### 1.4 前端（复用 Dashboard.vue，不引图表库）

- 顶部 4 张卡：今日行数 / 成功率 / p95 耗时 / 内存+磁盘水位。
- 三条内联 SVG sparkline（手写 20 行 polyline，不装 ECharts）。
- 「最慢 10 个任务」「近 7 天失败率」两张小表。
- 告警规则放在「设置」弹层，不做独立页面。

### 1.5 验收

1. 跑 10 分钟，`SELECT count(*) FROM stat_sample` > 100；
2. `GET /api/stats/series?name=proc.rss_mb&from=…` 返回 ≥10 个点；
3. 手动把 `proc.rss_mb` 规则设成 `gt 1`，5 分钟内收到一条企业微信，冷却期内不重复；
4. `curl /metrics | head` 输出合法 Prometheus 文本；
5. 7 天后 `stat_sample` 行数降到 ≤ 17,000（滚动生效）。

---

## 2. P0-B 备份与恢复（0.5–1 天）

### 2.1 做法

SQLite 支持在线热备，一条语句即可，不用停机、不用新进程：

```sql
VACUUM INTO '/data/backup/data2x-20261205-0230.db';
```

- 调度：每日 02:30（写死在 `scheduler`，不占 job 表）+ 每次发布前由 `release_14059.py` 自动触发一次。
- 保留：`data2x-*.db` 留最近 14 份 + 每月 1 号留 3 份，其余删除。
- 一并备份：`.d2xkey`（加密密钥，丢了连接密码解不开）、`data/dbt`（小）、`data/_mvwork`（DDL 存档）。
- 校验：备份完 `PRAGMA integrity_check` + `SELECT count(*) FROM job`，结果写进日志和「备份记录」表；失败推企业微信。
- 恢复：文档化三步（停容器 → 拷 db+key → 起容器），并在 `/api/system/backup` 提供「立即备份」「列出备份」「下载备份」。

### 2.2 接口

```
POST /api/system/backup          # 立即备份，返回文件名+大小+校验结果
GET  /api/system/backups         # 列表（时间/大小/校验状态）
GET  /api/system/backup/{name}   # 下载（仅 admin）
```

### 2.3 Doris 侧

不做逻辑备份（42 GB 备份/恢复都慢），改为**结构性方案**：加 BE 到 3 节点、副本数 2。
这一条不属于代码工作量，属于买机器；方案里只给 checklist（扩 BE → 改副本 → 重平衡 → 验证）。

### 2.4 验收

1. 点「立即备份」→ 生成文件，`sqlite3 backup.db "PRAGMA integrity_check"` = ok；
2. 删掉一份临时库，用备份恢复后任务数/用户数一致；
3. 每日 02:30 自动产生一份，14 份轮转正确。

---

## 3. P1-A 任务依赖 DAG（3–4 天）

现状是「任务之间没有依赖」，这在多任务共用 ODS 表时会出现半成品数据。

### 3.1 数据模型

```sql
CREATE TABLE IF NOT EXISTS job_dep (
  job_id      INTEGER NOT NULL,
  depends_on  INTEGER NOT NULL,
  lookback    INTEGER NOT NULL DEFAULT 86400, -- 上游多久内成功算数
  PRIMARY KEY (job_id, depends_on)
);
```

### 3.2 调度语义（最小可用）

- `scheduler::tick()` 里，对每个到点的 cron 任务：先查上游最后一次 run，
  若 `SUCCEEDED` 且 `end_at > now - lookback` → 正常触发；
  否则**跳过本轮**并写 `run_event`：`上游 #166 未成功（最近：FAILED 08:12），本轮跳过`。
- 手动「立即运行」默认忽略依赖，但要二次确认（前端弹「上游未完成，仍要跑？」）。
- 成功后可选「连带下游」：`POST /api/jobs/{id}/run?downstream=1`，按 DAG 拓扑依次触发。
- 循环依赖在建边时检测（DFS），拒绝保存。
- 前端 `Jobs.vue` 加「上游」多选 + 任务卡片上一个小徽标（有依赖 / 被依赖 N 个）；`Lineage.vue` 增加 job 级依赖图（现在只有 dbt 表级）。

### 3.3 验收

1. 建 A→B 依赖，A 失败时 B 不跑且 run_event 有跳过原因；
2. A 成功后 B 下一轮正常跑；
3. 循环依赖保存被拒并提示；
4. `?downstream=1` 按序触发 A→B→C。

---

## 4. P1-B 行列级权限 + 脱敏（3–5 天）

现在是「登录了就能看全库」，客户/金额数据人人可见。

### 4.1 数据模型（最小集）

```sql
CREATE TABLE IF NOT EXISTS perm (
  user_id INTEGER NOT NULL,
  conn_id INTEGER NOT NULL,
  schema  TEXT NOT NULL DEFAULT '*',
  tbl     TEXT NOT NULL DEFAULT '*',
  action  TEXT NOT NULL DEFAULT 'read',  -- read | write
  PRIMARY KEY (user_id, conn_id, schema, tbl, action)
);
CREATE TABLE IF NOT EXISTS column_mask (
  conn_id INTEGER NOT NULL,
  schema  TEXT NOT NULL,
  tbl     TEXT NOT NULL,
  column  TEXT NOT NULL,
  mask    TEXT NOT NULL,               -- full | phone | id | amount | hash
  PRIMARY KEY (conn_id, schema, tbl, column)
);
```

规则：`admin` 永远全权；`editor` 默认全库读写但受 `column_mask` 约束；`viewer` 只读且只限 `perm` 里显式授权的表。

### 4.2 强制点（必须全覆盖，否则等于没做）

1. `/api/probe/*`（连接里手写 SQL 的地方）——SQL 解析出表名 → 校验 `perm`；
2. `/open/{name}` 数据 API——按 API Key → 用户 → 校验；
3. `/api/metrics/{id}/query`——按 metric.model 校验；
4. `/api/runs/{id}/rows` 结果预览——按 run 的源表校验；
5. 返回结果按 `column_mask` 打码（`张*`、`138****1234`、金额取整/区间）。

### 4.3 验收

1. viewer1 访问未授权表返回 403 且提示「无权访问 SAPHANADB.VBAK」；
2. 有 `column_mask(KNA1.NAME1)=phone` 时，viewer 查 KNA1 看到打码值，admin 看到原文；
3. 数据 API 用 viewer1 的 Key 调用受同样限制；
4. admin 不受任何限制。

---

## 5. P1-C 资产目录（4–5 天）

### 5.1 数据模型

```sql
CREATE TABLE IF NOT EXISTS catalog (
  conn_id     INTEGER NOT NULL,
  schema      TEXT NOT NULL,
  tbl         TEXT NOT NULL,
  layer       TEXT NOT NULL DEFAULT '',   -- ods/dwd/dws/ads
  owner       TEXT NOT NULL DEFAULT '',
  sensitivity TEXT NOT NULL DEFAULT '',   -- public/internal/confidential
  description TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (conn_id, schema, tbl)
);
```

### 5.2 做法

- 自动发现：扫 `SHOW TABLES`（已有）+ 从 `job_table`/`metric.model` 反推「谁在写/谁在读」，生成初始目录；
- 人工补充：负责人、分层、敏感级、业务描述、标签；
- 搜索：按表名/描述/负责人/标签模糊匹配；
- 联动：点一张表 → 看它的上游任务、下游 API/指标/质量检查、最近 7 天同步成功率（直接复用 P0-A 的指标）；
- 前端新增 `Catalog.vue`（列表 + 详情抽屉）。

### 5.3 验收

1. 自动发现出 376 张表（含 Doris 侧 + 连接侧）；
2. 给 `KNA1` 设 owner=财务、sensitivity=confidential 后，搜索能命中；
3. 表详情能看到关联任务与质量结果。

---

## 6. P2 服务网关加固（3–4 天）

现有：API 定义 + `/open/{name}` + API Key + 调用记录（`api/dataapi.rs`）。
缺的是「防止一个调用方打爆库」：

- **令牌桶限流**：每个 Key 默认 5 QPS / 突发 10，内存 `Mutex<HashMap<key_id, Bucket>>`，超限返回 429 + `Retry-After`；
- **日配额**：`api_quota(key_id, day, used)`，超过 `quota_per_day` 返回 429；
- **计量**：每次调用记 1 行（已有 `calls` 表），按天聚合给 `/api/keys/{id}/usage`；
- **版本**：`/open/{name}?v=2`，DataAPI 记录里加 `version` 字段；
- **结果缓存**（可选）：`GET` 类 API 按 URL+参数缓存 30 秒（内存 LRU，上限 200 条），命中率会很高。

验收：单 Key 压测 20 QPS 被限到 5 QPS；配额用尽返回 429；`/usage` 数字与实际调用一致。

---

## 7. 排期与依赖

| 周 | 交付 | 依赖 |
| --- | --- | --- |
| W1（2–3 天） | P0-A 轻量可观测 + P0-B 备份 | 无 |
| W1 尾–W2 初 | P1-A 任务 DAG | P0-A 的 run 统计可复用 |
| W2 | P1-B 行列权限 + 脱敏 | 需要 P1-C 的「表」作为权限对象（可先做权限，目录随后补描述） |
| W3 | P1-C 资产目录 + P2 网关加固 | 目录用 P0-A 指标、P1-A 任务关系 |

两周内能拿到「可观测 + 可恢复 + 有依赖」三件最要命的；权限和目录在第三周。
`/metrics` 文本端点在 P0-A 里顺手做完，将来若要接 VictoriaMetrics/Prometheus，**不用改任何采集代码**。

---

## 8. 明确不做（避免为「像中台」而做）

- 不上 Prometheus / Grafana / Kafka / Flink / Iceberg；
- 不拆微服务（现在 5 进程 + 单库已经够）；
- 不做全量 CDC（HANA 只读，没有日志订阅权限）；
- 不做多租户与计费（当前无此业务诉求）；
- 审计按用户要求不做（如将来合规要求，最小版本是 1 张 `audit_log` + 写操作拦截，0.5 天可加）。