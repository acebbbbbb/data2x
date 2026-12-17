# DATA2X Round 4 DORIS-01 — 真实 Doris 三源 Cursor 验证报告

> 状态：**最终 strict 验证通过**（20/20 cases passed，exit 0，完成于 2026-12-17 12:02:03 +08:00；被测 **v4 exe** 实测 mtime `2026-12-17T11:39:24+08:00` / `33,576,448 bytes`，sha256 `2b5abb962ca24a26457d7c4bf4734ca82a5d7e180bed10d1597e02e9fe082181`；`code_head=9465bf6750d4d7fbf9527ac773ac8a9f84ea6aa0` clean（`docs/audit` 证据按 runner 排除）。
> 数据来源：**real Doris** + 隔离 QA SQLite + 本地 isolated QA backend；不是 mock、不是 SQLite 冒充 Doris。
> 证据 JSON：`docs/audit/doris-round4-evidence.json`（最终）；`docs/audit/doris-round4-prefix-discovery.json`（修复前发现，旧 exe）。
> 可复现脚本：`scripts/doris_round4_integration.py`。
> **本报告与证据不含连接地址、账号、口令、Token 或 Authorization；连接信息只从环境变量读取。**
> 生产表/生产 MV/生产 SQLite 均未写入；验证只使用一次性 QA database `qa_r4_*` 和临时 QA SQLite。

---

## 1. 结论摘要

| 项目 | 结果 |
|---|---|
| 真实 Doris 版本 | `doris-4.1.5-release-917b20be838`（`SELECT VERSION()` 协议返回 `5.7.99`；1 个 FE，FOLLOWER，IsMaster=true；host/端口脱敏） |
| 数据规模（真实） | table **5000**（今日）+ 200（昨日）= 5200；chain **2000**（今日）+100（昨日）+22 条 `marked=0` 隐藏；view **20 个 QA MV ×100 = 2000**（全部 SUCCESS） |
| prefix 隔离下三源 cursor 一致性 | **通过**：`kind=all` 9000 条 / 45 页与独立 baseline **逐条一致**，无重无漏；table/chain/view 单源各自一致（见 §4） |
| tie-break | 同秒最大 **557** 条；3 个跨 kind 同秒组；**39 个页边界切在同一秒内**；全局 `(started_at_key DESC, kind_rank ASC, id DESC, name ASC, raw_task_id ASC)` 与 baseline 相同 |
| 过滤 | status=ok/fail/running/stopped、keyword（table/chain/view/字面量/SQL-like）、日期边界、不足/整页/多页均与 baseline 相同 |
| cursor/fingerprint 负例 | 改 status/keyword/kind/date 的旧 cursor → 400 `cursor_filter_mismatch`；坏 base64/JSON/version/key → 400 `invalid_cursor`；limit 改变允许续页；12 个严格参数负例 400 |
| 真实 Doris 失败 | 将 QA SQLite 的 Doris conn 指向不可达 loopback → `kind=all/view` **503 `source_unavailable` 且无部分 items/cursor**；`kind=table` 仍 200；无 Doris conn 同样 503 |
| 无 keyword 隔离（修复前） | 旧 exe 下 `kind=view` 无 keyword 实抓 **2172 = 2000 QA + 172 条其他库 MV 任务**（生产 SAPDATA 当日）；已保存为 finding，不冒充通过 |
| 无 keyword 隔离（修复后） | `kind=view` 无 keyword：10 页 **2000 条全部 QA**、0 条非 QA、`ids_sha256=77e08c…` 与 baseline 相同；`kind=all` 无 keyword：45 页 **9000 条**、与 prefix-isolated baseline 逐条一致、0 条非 QA；当日生产 `SAPDATA` 任务 204 条被过滤，未混入 |
| 清理 | QA database 已 DROP，`SHOW DATABASES` 不存在；该库 `tasks()` 记录 **0**；临时 SQLite/日志目录已移除（脚本断言） |
| 未覆盖/限制 | view 任务全部 SUCCESS（未制造 FAILED/RUNNING view 任务）；单次实验室延迟而非浏览器性能；`total` 始终 null；chain `job_name` 旧 join 形状见 §7 |

---

## 2. 环境、隔离与边界

### 2.1 Doris 环境（脱敏）

- 版本：`doris-4.1.5-release-917b20be838`；`SHOW VARIABLES LIKE 'version_comment'` 同值；`SELECT VERSION()` = `5.7.99`（MySQL 协议）。
- 1 个 FE：role=`FOLLOWER`，is_master=true，alive=true（`SHOW FRONTENDS`；未记录 Host/Name）。
- `tasks('type'='mv')` 的真实列（20 列，顺序）：`TaskId, JobId, JobName, MvId, MvName, MvDatabaseId, MvDatabaseName, Status, ErrorMsg, CreateTime, StartTime, FinishTime, DurationMs, TaskContext, RefreshMode, NeedRefreshPartitions, CompletedPartitions, Progress, LastQueryId, ComputeGroup`。
  - 通过 MySQL 协议读取时，`pymysql` 对这些 TVF 列统一返回 BLOB/bytes（type_code 252）；Rust `value_to_string` 按 UTF-8 转文本，`TaskId` 是 15 位数字串（`CAST(TaskId AS BIGINT)` 可用）。
  - `MvDatabaseName` 是**真实存在**的列（生产：`SAPDATA`、`dbt_demo`；QA：`qa_r4_*`）。
- 关键平台事实（决定隔离方式）：
  1. `tasks('type'='mv')` 是**全集群**任务历史，不随当前 session database 收敛；即使 `connection.database=qa_r4_*`，查询仍会返回 `SAPDATA`/`dbt_demo` 的 MV 任务。修复前 Rust view SQL 没有 `MvDatabaseName` 过滤。
  2. `tasks('type'='mv')` 对**每个 `MvName` 最多返回 100 条**任务历史。生产 17 个 SAPDATA MV 各 100 条 + dbt_demo 3 条 = 1703 条；4 个 QA MV 即使 REFRESH 多次也只能看到 400 条。**需要 20 个 QA MV ×100 条才能得到 2000 条 view 数据**（并非 2000 个 MV）。
  3. `SHOW FRONTEND CONFIG`：`mtmv_task_queue_size=1024`、`job_mtmv_task_consumer_thread_num=1`；快速连发 REFRESH 会出现 `Dispatch task failed ... queue size is full`。脚本捕获并按 MV 重试；最终 20 个 MV 各 100 条、2000 条全部 SUCCESS。
  4. 修复前运行 seed 期间，生产 `SAPDATA` 有 1 个从 10:30:01 开始的 RUNNING MV 刷新，单 consumer 被占期间 QA 任务 PENDING；这是真实共享集群现象，未中断/修改生产任务，最终等待其完成并继续。最终 strict 运行未遇到长占用（seed 104.6s）。

### 2.2 隔离与不写生产

- QA database 名称：最终 strict 运行是 `qa_r4_20261217_115844`；修复前发现运行是 `qa_r4_20261217_103131`。两者都是唯一、一次性 QA database，记录在各自 evidence `.qa.database` 中且均已清理。
- QA Mysql/Doris 对象只在上述 database：`qa_src` + 20 个 `qa_r4_..._mv_*` 异步 MV。
- table/chain 数据只在**隔离 QA SQLite**（`data/_testtmp/doris_round4_<prefix>/data2x.db`，由本地 loopback、`DATA2X_AUTH=off`+`DATA2X_DEV_MODE=1` 的 isolated QA backend 使用）；生产 SQLite、生产后端 8787 数据、生产表均未修改。
- 生产后端仅做只读可达性探测：`GET /api/health` 200；无 session 的 `/api/auth/me`、列表 GET 返回 401，因此**没有**用生产后端做写操作或读取业务数据；真实验证全部在 isolated QA backend 上完成。
- 临时 QA SQLite 内的 Doris 连接使用 `tls_mode=disable` + `DATA2X_TLS_ALLOW_DOWNGRADE=1`（仅限一次性本机 QA，Doris QA 环境无 TLS）；所有连接地址/账号/口令只来自环境变量，不写入证据、脚本输出或报告。
- 清理：脚本 `finally` 中 DROP 自己的 QA DB，核对库不存在且该库 `tasks()` 计数归零，然后删除临时 SQLite、临时 `.d2xkey`、backend 日志与工作目录；生产对象零改动。

### 2.3 数据来源声明

- `data_source: real`；`doris_real: true`；`sqlite_qa: true`；`mock_used: false`。
- Doris 数据由真实 `tasks('type'='mv')` + 真实异步 MV 刷新生成，未使用 SQLite/Mock 替代 Doris。
- table/chain 是隔离 QA SQLite 中的合成数据，但通过**真实 HTTP cursor API + 真实 SQL 查询/排序/合并**验证；不能把这些当作生产 SQLite 的实测性能。

---

## 3. 测试数据集与生成方式

生成脚本：`scripts/doris_round4_integration.py`（唯一事实来源；本报告数字从 JSON 证据读取）。

| 来源 | 今日 | 昨日 | 其他 | 总计/说明 |
|---|---:|---:|---:|---|
| table（QA SQLite `run`，join `job`） | 5000 | 200 | — | 5200；状态：SUCCEEDED 3937 / FAILED 362 / RUNNING 294 / STOPPED 229 / SKIPPED 178（今日）；message=NULL 452、finished_at=NULL 320；最大同秒 300 条（首个 view tie 秒） |
| chain（QA SQLite `chain_run`，join `chain`/`job`） | 2000 可见 | 100 可见 | +22 `marked=0` 隐藏 | 可见 2100；今日 SUCCEEDED 1559 / FAILED 285 / SKIPPED 156；message=NULL 153、since/until 缺失 383；最大同秒 180 条；隐藏行必须被 SQL 排除 |
| view（Doris `tasks('type'='mv')`，QA DB） | 2000 | 0 | — | **20 个 QA async MV ×100 条**；全部 SUCCESS；53 个不同 `CreateTime` 秒；最大同秒 557 条；TaskId 全数值；MV 名称尽含唯一 QA 前缀 |
| 合计（今日 prefix-isolated） | 9000 | 300 | — | `kind=all` 今日 9000 条；昨日 300 条（table 200 + chain 100，view 0） |

**Tie-break 构造**：脚本先从真实 Doris 取 QA view 任务的 `CreateTime`（降序前 3 个秒），再把 table 300 条/秒、chain 180 条/秒放到这些秒上，因此同一个 `started_at_key` 下真实存在 table→view→chain 跨来源混合。table 有 `id` 1..5200、chain 有 `id` 1..2122（含 hidden），不同 kind 的 id 语义独立；view 的 `id` 为 15 位 TaskId。最终 `kind=all` 证明：同秒内所有来源按 `kind_rank ASC` 排列，页边界切开 557 条同秒组后仍无重无漏。

**View 造数过程（最终 strict 运行真实实测）**：20 个 MV `BUILD IMMEDIATE` 生成 20 条任务；随后 1980 次成功 REFRESH（另有 206 次 queue-full 被拒绝并重试；`refresh_attempts=2186`）；`tasks()` 最终 2000 条，每 MV 恰 100、每 MvName 恰 100，全部 SUCCESS；`setup_seconds=106.676`。修复前运行因等待生产长刷新，`setup_seconds=388.456`、queue-full 735 次。脚本对不足 2000 的情况有 top-up 和 90–420s 等待；`R4-DORIS-DATASET` 对 <2000 会失败，防止拿 400 条冒充 2000。

---

## 4. Cursor 一致性结果（prefix 隔离；最终新 exe strict 全量通过）

数据源：`docs/audit/doris-round4-evidence.json`（最终新 exe strict，20/20 passed）。修复前旧 exe 的 prefix-isolated 运行也在相同数据规模上全部通过，保存在 `docs/audit/doris-round4-prefix-discovery.json`（唯一差别是无 keyword 范围检查被 blocked，以及延迟略不同）。

### 4.1 全量遍历 vs 独立 baseline

Baseline：独立直接查询 QA SQLite 的 `run`/`chain_run` 与 Doris 的 QA `tasks()` 行，按契约字段/筛选/排序在 Python 生成（不经过 cursor 接口）；不是把分页结果反推为 baseline。每页断言：HTTP 200、`items` 数、`has_more`/`next_cursor` 互斥、全页最多 limit、`total=null`、`from/to/kind` 回显、无重复 id、cursor 结构/v1/endpoint/sort/order/fp/key==last item key，最终与 baseline 的 id 序列 + 完整 payload 逐条相等。

| Case | 结果 | 页数 | 条数 | 每页大小 | 中位/ P95 / max (ms) |
|---|---|---:|---:|---|---:|
| `R4-DORIS-ALL-PREFIX`（all, keyword=prefix, limit=200） | **PASS** | 45 | 9000 | 45×200（最后一页也满 200，仍正确 `has_more=false`） | 462.6 / 712.71 / 775.08 |
| `R4-DORIS-TABLE-PREFIX`（table） | **PASS** | 25 | 5000 | 25×200 | 139.27 / 234.49 / 236.05 |
| `R4-DORIS-CHAIN-PREFIX`（chain） | **PASS** | 10 | 2000 | 10×200 | 168.64 / 263.33 / 263.33 |
| `R4-DORIS-VIEW-PREFIX`（view） | **PASS** | 10 | 2000 | 10×200 | 176.2 / 303.79 / 303.79 |

- `kind=all` 45 页的 `ids_sha256 = 65b74eeea79ea3a707931cbed45db315cd3ce64718a8522c17c1b447dd066f6f`（== baseline）、`items_sha256 = 75cb5d391c4fac104c39a04ad58ac60551f242bcee8ab86d7d4748f5b659b0f9`（== baseline）；独立 baseline 逐条与拼接结果一致，未做任何放宽。
- 单源 table/chain/view 同样全量一致；单页/最后一页、每页 200、`has_more` 均正确。
- `R4-DORIS-CURSOR-FIXTURE` 的首个 all/limit=50 cursor 续页从 baseline[50] 开始；同一 filters 改为 limit=100 仍接受，返回 baseline[50..149]（**limit 不参与 fp**）。

### 4.2 Tie-break 实测（ALL-PREFIX）

`tie_stats`（来自 9000 条真实结果与 baseline 对照）：

- `distinct_started_at_keys=777`；`adjacent_same_time_pairs=8223`；
- `cross_kind_time_groups=3`（同一秒同时有 table/view/chain）；
- `page_boundaries_splitting_same_time=39`（页尾/下一页首同一 `started_at_key`）；
- `max_items_same_time=557`（同秒 557 条：300 table + 77 view + 180 chain 一类组合）；
- 例子：`2026-12-17 11:58:52` 557 条、`11:59:41` 501 条、`11:59:40` 499 条、`11:58:51` 495 条。
- 第一页：从 `(11:59:42, table id 300)` 到 `(11:59:42, table id 101)`；page2 从 table id 100 继续，之后同秒内按 table→view→chain、id DESC/name/rawTaskId 继续；page45 最后一页仍 200 条且 `has_more=false`（9000 整除以 200）。
- 对每页每个非末页 cursor 解码核对：`v=1, endpoint=runs-all, sort=started_at, order=desc, fp` 固定且等于 `cb6261f6e1f4fd20`（main all query），`key == [started_at_key, rank, id, name, raw_task_id]` 与最后一条 item 严格一致；所有 44 个 next cursor 均通过。

### 4.3 过滤 / 边界结果（最终新 exe prefix 隔离）

| Case | 过滤条件 | 条数/页 | 结果 |
|---|---|---:|---|
| `R4-DORIS-STATUS-OK` | kind=all, status=ok | 7496 / 38 页（末 96） | PASS；含 2000 view SUCCESS |
| `R4-DORIS-STATUS-FAIL` | status=fail | 647 / 4 页（末 47） | PASS |
| `R4-DORIS-STATUS-RUNNING` | status=running | 294 / 2 页（末 94） | PASS |
| `R4-DORIS-STATUS-STOPPED` | status=stopped | 229 / 2 页（末 29） | PASS |
| `R4-DORIS-KEYWORD` | `needle_one` table | 12 / 1 页 | PASS；另 `needle_multi` table 188（2 页）；run.message 15；chain.message 11；view 名 alpha 100；`needle_one` all=12 |
| `R4-DORIS-KEYWORD-LITERAL` | `keyword=<prefix>%`；`<prefix>' OR '1'='1` | 0 / 1 页 | PASS；`%` 不是通配、SQL-like 文本不是注入，返回空且 200 |
| `R4-DORIS-DATE-RANGE` | from=to=yesterday | 300 / 2 页（table 200 + chain 100；view 0） | PASS；tomorrow → 0 条；today→9000（主遍历） |
| `R4-DORIS-PAGE-BOUNDARIES` | kind=table&keyword=needle_one，limit=50/12/5 | 50→12（1 页）；12→12（1 页）；5→[5,5,2]（3 页） | PASS；不足一页/刚好一页/多页；全部 baseline 一致 |
| `R4-DORIS-DATASET` | 数据规模断言 | table 5000 today / chain 2000 today / view 2000（20 MVs） | PASS（旧 400-view 运行不通过此断言） |

状态分布来自 table/chain 生成状态；view 的 2000 条全部 `SUCCESS`，所以 `status=ok`/`all` 覆盖 view，`fail/running/stopped` 覆盖 table/chain 的对应真实状态；**没有制造 FAILED/RUNNING 的 view 任务**（见 §8 限制）。

### 4.4 cursor/fingerprint 与参数负例

| Case | 实际请求 | 结果 |
|---|---|---|
| `R4-DORIS-CURSOR-MISMATCH` | 取有效 all cursor 后改 status / keyword / kind / date 任一 | 4/4 → HTTP 400 `cursor_filter_mismatch`；不返回数据 |
| `R4-DORIS-CURSOR-INVALID` | 坏 base64url、截断、bad JSON、version=2、key 长度 2 | 5/5 → HTTP 400 `invalid_cursor` |
| 同上 | 把 runs-all cursor 用于 `/api/runs?pagination=cursor` | HTTP 400 `cursor_filter_mismatch` |
| 同上 | 同 filters 改 limit=100 并带旧 cursor | HTTP 200，从 baseline[50] 继续 100 条（limit 不参与 fp） |
| `R4-DORIS-PARAM-NEGATIVES` | missing_from, invalid_from=2026-02-30, reversed_range, invalid_kind, invalid_status, invalid_sort=id, invalid_order=asc, limit=0/201, unknown_param, since/latest in cursor | 12/12 → HTTP 400，`code` 分别 `missing_from/invalid_from/invalid_date_range/invalid_kind/invalid_status/invalid_sort/invalid_order/invalid_limit/unknown_parameter/unsupported_filter` |

### 4.5 fail-closed（真实网络错误，不切生产）

只改**临时 QA SQLite** 中 Doris conn 的目标（不可达 loopback）或临时 `kind`（无 Doris conn），然后立即恢复；生产 Doris 未被停用/修改：

| 场景 | 请求 | 结果 |
|---|---|---|
| Doris unreachable（QA conn→loopback 端口 1） | `kind=all` | **503**，`code=source_unavailable`，耗时 2387.34ms；body 无 `items`/`next_cursor` |
| 同上 | `kind=view` | **503**，`code=source_unavailable`，2006.24ms；无部分页 |
| 同上 | `kind=table` | **200**，18.06ms，返回 table 页（不依赖 view） |
| 无 Doris 连接 | `kind=view` | **503**，`code=source_unavailable`，2.31ms |
| 恢复 QA conn 后 | `kind=all` | 200（正常恢复） |

最终 strict evidence 中数字以 `R4-DORIS-FAIL-CLOSED` metrics 为准。

---

## 5. 无 keyword 隔离发现与修复后验收

### 5.1 修复前发现（旧 exe，真实 Doris 4.1.5）

`docs/audit/doris-round4-prefix-discovery.json`（2000-view 运行，`--allow-global-view-mix` 的 blocked case）：

- endpoint：`GET /api/runs/all?pagination=cursor&from=2026-12-17&to=2026-12-17&kind=view&limit=200`（**无 keyword**）。
- 11 页合计 **2172 条**：QA `2000` + 其他库 **172** 条（全部生产/其他库 MV 任务，`SAPDATA` 当日 172；`dbt_demo` 在更早日期未落入 today），非 QA 名称如 `ZTBI_FICO_BILLING_ALL_OPT`、`ZTBI_MM_MATDOC`、`fidoc_base` 等。
- 当时 `SHOW DATABASES` 中 `SAPDATA` 总任务 1700、`dbt_demo` 3、QA 2000；`tasks()` 全集群可见。仅 `keyword=qa_r4_<prefix>` 隔离时 2000 条全部为 QA（prefix tests 全过）。
- 仅首屏不足证明混合（2000 条新 QA 先占满页），本脚本对无 keyword **完整翻完 11 页**才发现 172 条非 QA；已保存为 finding `F-DORIS-VIEW-DB-SCOPE-PRE-FIX`（high）。
- 旧 exe 为 10:27:01 构建（evidence 中 `data2x_binary_sha256=a318a0f50f4510b17a5b0003a9d039321b4f83ac4003c72f2135d1d0cf7d0276`）；该运行在源码已含过滤修复后但 exe 重建前，故仅作修复前发现，不作修复后证明。

### 5.2 修复后最终验收（新 exe strict）

最终证据：`docs/audit/doris-round4-evidence.json`（本次 v4 重跑）。被测 **v4 exe**：`target/debug/data2x.exe`，实测 mtime `2026-12-17T11:39:24+08:00`、`33,576,448 bytes`、sha256 `2b5abb962ca24a26457d7c4bf4734ca82a5d7e180bed10d1597e02e9fe082181`；二进制包含 `MvDatabaseName` 过滤标记与 v4 父级索引标记 `idx_job_parent`（`db.rs SCHEMA_VERSION=4`，v4 新增 `idx_job_parent_id_id ON job(parent_id, id DESC)`）。该 v4 迁移不改变 `runs/all` 行为，本次 isolated QA SQLite 由该 exe 新建。

**Clean 绑定（runner 口径）**：在 `code_head=9465bf6750d4d7fbf9527ac773ac8a9f84ea6aa0` 的干净 detached worktree 上运行本脚本（`docs/audit` 证据排除），evidence 记录 `worktree_clean=true`、`dirty_files=[]`、`source_stable=true`；另由 `scripts/lib/audit-meta.mjs collectSourceState` 对同一 clean HEAD（排除 `docs/audit` + `EVIDENCE_OUTPUT_EXCLUDES`）计算并补录 `source_fingerprint_sha256=9576965d9b82c4ba48d7f89cbff1e87dd15533742af709d514751d7fd3dc989f`（结果字段未改动）。源码哈希运行前后一致：`runs.rs=2a5ee0d0…4edf9ca`、`pagination.rs=2db6111f…22b60c`、`mysql.rs=a2a66539…67765e`。lead 消息中的 exe 时间 `11:33:43` 与本次实际被测文件 mtime `11:39:24` 不同（同为 33,576,448 bytes 的 v4 构建）；本报告以实际文件的 sha256/mtime 为准。

- **`R4-DORIS-VIEW-SCOPE`（无 keyword，kind=view）**：`GET /api/runs/all?pagination=cursor&from=2026-12-17&to=2026-12-17&kind=view&limit=200` → **10 页、2000 条、全部 QA 库 MV**；`non_qa=0`；`ids_sha256=77e08caf3670cad66ef539b67692c46eab3875067ff26b7393b6d7a6fc97595c`、`items_sha256=7c4691355853afe6b770f9aa5fe07a216cfa75281f28e1052230c626b80bd71b`，均与 QA-DB baseline 相同；`cursor_fp=c35fc66450e63cdb`；中位 75.0ms / P95 81.88ms（单次 lab）。
- **`R4-DORIS-ALL-SCOPE`（无 keyword，kind=all）**：45 页、**9000 条**，与 prefix-isolated baseline 完全相同（id/items hash 同 `65b74e…`/`75cb5d…`）；没有 `ZTBI_*` 等非 QA view 名称；中位 271.98ms / P95 526.63ms。
- 对照当日库级数量：`SAPDATA` 204 条、`dbt_demo` 0 条（today；其历史总数 3）、QA 2000 条；全局 `tasks()` 本可返回 204 条生产任务，但被测二进制过滤后**一条也没有进入** QA 结果。`R4-DORIS-VIEW` 全量 baseline 对比无重无漏（见 §4）。
- 结论：**`MvDatabaseName = connection.database` 修复在真实 Doris 4.1.5 上生效**，`tasks()` 全集群可见的隔离缺陷已解决；旧 exe 的 172 条混合发现保留在 §5.1 及 `doris-round4-prefix-discovery.json`，不撤销、不冒充。
- 最终全部 cases：**20 passed / 0 failed / 0 blocked / 0 skipped，exit_code=0**；清理：QA DB `qa_r4_20261217_115844` 已 DROP、不存在、该库 `tasks()` 计数 0、临时目录已移除。

**与上一轮（11:02 旧 v4-prev 轮）差异说明**：数据规模/所有 20 个 case 结果、过滤条数（status 7496/647/294/229、昨日 300、明日 0、keyword 12/188/15/11/100）完全一致；由于每次重建 QA 数据、view CreateTime 不同，tie 分布与字节 hash 不同（上一轮同秒最大 501 / 边界 40；本轮 557 / 39），属数据重建差异，不是回归。延迟从上一轮全量中位 562.1ms 降至本轮 462.6ms，但本次是单次 lab、共享 Doris/本机负载不同，不能当作 v4 的性能改善结论；原始逐页值均保留。

---

## 6. EXPLAIN 与耗时观察

### 6.1 Doris `tasks('type'='mv')`（真实 EXPLAIN）

最终 `doris-round4-evidence.json.explain`：`doris_db_scoped_predicate_present=true`，SQL 形状含 `AND MvDatabaseName = 'qa_r4_20261217_115844'`；`EXPLAIN` 返回 **50 行**。关键行（完整 plan 在 evidence，脱敏）：

```text
limit: 201
order by: CreateTime[#32] DESC, cast(TaskId as BIGINT)[#36] DESC, MvName[#29] ASC, coalesce(TaskId, '')[#37] ASC
algorithm: heap sort
local merge sort
limit: 201
final projections: _tvf_tasks.MvName[#4], _tvf_tasks.Status[#7], ... CAST(_tvf_tasks.TaskId[#0] AS bigint), ...
```

- 观察：`tasks('type'='mv')` 是真实 TVF（`_tvf_tasks`）历史表函数；计划中体现为 TVF 扫描 + `heap sort` + `local merge sort` + `limit 201`，没有普通二级索引的 early limit 路径。`MvDatabaseName` 条件进入 SQL 谓词（修复后），但无法仅凭 EXPLAIN 行证明其物理下推位置；不能把计划行数当真实扫描行数。
- 每页（limit=200）真实 API 延时的中位约 **0.56s**（all；见 §6.3），Doris view 单源约 0.30s；这是共享 FE/TVF 的真实成本，需运营层知悉，不能宣称“索引已优化”。
- `EXPLAIN` 的 SQL 形状由脚本按契约/源码还原（不是从后端抓包/改 Rust 拦截）；字段、谓词（含 DB 过滤）、排序与源码一致；未使用 `EXPLAIN ANALYZE`。

### 6.2 SQLite（table/chain，`EXPLAIN QUERY PLAN`）

```text
table: [[5, 0, 0, 'SCAN r'], [13, 0, 0, 'SEARCH j USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN'], [49, 0, 0, 'USE TEMP B-TREE FOR ORDER BY']]
chain: [[6, 0, 0, 'SCAN c'], [18, 0, 0, 'SEARCH k USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN'], [23, 0, 0, 'SEARCH j USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN'], [64, 0, 0, 'USE TEMP B-TREE FOR ORDER BY']]
```

- table：`SCAN r` + `SEARCH j USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN` + `USE TEMP B-TREE FOR ORDER BY`；
- chain：`SCAN c` + 两次 `SEARCH ... USING INTEGER PRIMARY KEY` + `USE TEMP B-TREE FOR ORDER BY`；
- 这说明当前 `substr/replace` 时间过滤与表达式排序仍不能走索引（旧报告已标注的遗留）；功能正确、数据量 9000 时 SQLite 部分约数十 ms，仍不应宣称已解决大表索引性能。

### 6.3 单次 lab 延迟（非浏览器/非生产性能）

- 最终 v4 exe 2000-view 数据：`kind=all` 45 页中位 **462.6ms** / P95 **712.71ms** / max **775.08ms**（每页 200；含 Doris view 查询 + SQLite+e2e）；table-only 25 页中位 **139.27ms**（P95 234.49ms）、chain-only 10 页中位 **168.64ms**、view-only 10 页中位 **176.2ms**。首屏/每页原始值在 `page_latencies_ms`，全部保留未删。上一轮（10:57–11:02，旧 v4-prev 运行）同规模中位 562.1ms，差异属共享 Doris/本机负载与单次 lab 噪声，不作为 v4 性能改善结论。
- 这是单次、单隔离后端、loopback、无浏览器渲染的 **实验室 API 延迟**，不是用户 INP/真实 GPU/生产 SLA；未做 n≥5 重复性能统计。`total=null` 使 UI 无需 COUNT，但每页仍需真实 `tasks()` 查询。

---

## 7. 真实环境下观察到的其他事实/限制

1. **`tasks()` 每 MvName 100 条上限**：真实 17 个生产 MV 全部恰好 100 条；QA 4-MV 实验最多 400；20-MV 才能到 2000。对 `runs/all` 新 cursor 模式而言，若某 MvName 单日任务 >100，`tasks()` 自身只暴露最近 100 条；这不是 cursor 截断，而是 Doris TVF 的可见性限制，需产品/运维知悉（本任务没有改 Doris 配置）。
2. **`tasks()` 列通过 MySQL 协议都是 BLOB/bytes**：Rust `value_to_string` 文本化；SQL 内 `CAST(TaskId AS BIGINT)` 可用；PyMySQL 客户端与后端看到的列类型不同不构成 bug。
3. **chain `job_name` 旧 join 形状**：`crates/data2x-server/src/api/runs.rs` 的 cursor 与 legacy 都用 `LEFT JOIN job j ON j.id = c.run_id`；`chain.rs` 写入的 `run_id` 是 run id，不是 job id，所以真实链记录的 `job_name` 往往为空/指向无关 job。本 baseline 如实按当前 SQL join 结果对齐；chain 的 keyword 测试因此用 chain name/message，目标 job name 字段覆盖受此 legacy 问题限制。属于**既有数据映射问题**（非 cursor 引入），建议另开修复（不阻塞本轮分页）；已写入 evidence `limitations`。**未改 Rust 源码。**
4. **view 状态只有 SUCCESS**：这 20 个 QA MV 所有 refresh 成功，没有制造 FAILED/PENDING/RUNNING 的 view 任务；状态过滤对 view 的可用分支（ok/all）真实覆盖，fail/running/stopped 由 table/chain 真实状态覆盖。若需验证 Doris view 失败状态码映射，应在独立 QA 表/MV 上故意让 refresh 失败，后续补测（不修改生产）。
5. **没有快照/TTL**：cursor 无过期时间（仅结构+fp 绑定）；并发写入/生产任务刷新时是实时数据，无强一致快照；本验证在 prefix QA 静态数据上比较 baseline，生产并发漂移未做。`total` 恒 null。
6. **无 keyword 的 `all` 在修复前**：也会混入其他库 view；最终修复后无 keyword view 仅 QA 2000 条、all 仅 QA 9000 条，生产当日 204 条未混入。prefix 隔离测试（keyword=QA prefix）不受该问题影响，修复前也已全部通过。
7. **EXPLAIN 的 SQL**：脚本构造的 EXPLAIN SQL 非后端实际抓包 SQL（未改 Rust 拦截）；字段/谓词/排序按源码对齐。无法证明 Doris 优化器对后端真实 SQL 完全相同——谓词文本一致，属开源可复现估算。

---

## 8. 复现方式与清理

依赖：Python 3.13、PyMySQL 1.2.4、requests；Windows 本机；真实 Doris `DORIS_HOST`/`DORIS_PORT`/`DORIS_USER`/`DORIS_PASSWORD` 只从环境变量读取；隔离 QA backend `target/debug/data2x.exe`（`DATA2X_BIN` 可覆盖）。

```powershell
# 先在当前 shell 中设置 DORIS_HOST / DORIS_PORT / DORIS_USER / DORIS_PASSWORD；
# 连接值不写入脚本、报告或证据（此处不展示值）。
# 先重建含 view MvDatabaseName 过滤的新 exe（由 lead/pagination-rust 负责）
python scripts/doris_round4_integration.py `
  --target-view 2000 `
  --output docs/audit/doris-round4-evidence.json
```

- 修复前发现复现（仅用于修复前旧 exe）：加 `--allow-global-view-mix`，输出 `docs/audit/doris-round4-prefix-discovery.json`；当前源码修复后无需该 flag，脚本会 strict 检查无 keyword view/all。
- 脚本默认清理并验证：DROP QA DB（不存在、该库 tasks 数 = 0）→ 临时 SQLite/backend/日志目录删除。`--keep-db`/`--keep-temp` 仅调试，不应提交其产物；不要对已有 QA database 名重跑（脚本检测冲突直接失败）。
- 运行时间提示：20 MV ×100 任务最终 strict seed `setup_seconds=106.676`（1980 成功 REFRESH，206 次 queue-full 重试），修复前运行因生产长刷新占用单 consumer 为 `388.456s`；之后 cursor 全量测试约 1–2 分钟。若 `mtmv` 单 consumer 正被生产长刷新占用，seed 会更久，脚本有界等待并最终由 `R4-DORIS-DATASET` 防伪通过。
- 凭证脱敏：脚本不打印 host/port/user/password，不把连接配置写入 evidence；执行产生的临时 backend 日志在临时目录内并在结束时删除；不提交 `.d2xkey`/临时 DB。

---

## 9. 未覆盖 / 后续动作

- **无阻断项**：最终 strict 20/20、exit 0；QA DB/临时目录已清理验证。
- 保留限制：view 任务全部 SUCCESS（未制造 FAILED/RUNNING view 任务）；单次实验室数据（未做 n≥5 延迟统计/浏览器/真实用户）；`total` 恒 null；chain `job_name` 旧 join 形状（§7.3）；`tasks()` 100/MV 可见性 + TVF 全扫描成本；未做 Rust 源码修改，修复由 pagination-rust/lead 完成、本报告只做真实 Doris 黑盒验证。
- （通用）生产 HANA/Doris 写入路径、生产 SQLite、真实用户并发/权限（AUTH on）不在本 DORIS 任务；本次不写生产、不使用生产 session。
- 若要进一步覆盖：给 view 造 FAILED/CANCELED 任务；对 `tasks()` 大历史做更多样本的延迟统计（n≥5）与 Doris profile；评估对 `tasks('type'='mv')` 无法下推 MvDatabaseName/时间索引的长期性能方案；修 chain `job_name` join；修 `tasks()` 100/MV 上限的业务影响。

---

## 10. 证据索引

| 文件 | 内容 |
|---|---|
| `scripts/doris_round4_integration.py` | 自包含可复现脚本；真实 Doris seed + isolated QA backend + HTTP 测试 + baseline + EXPLAIN + 清理 |
| `docs/audit/doris-round4-evidence.json` | 最终 strict 证据（v4 新 exe，**SHA-256 `4de12c1f8a8aa3a586e76451606fda240bcf9bb7c30174a06296f972090f6d5b`，978,315 bytes**）：版本/环境、20-MV 数据、案例/请求/响应摘录、cursor 链、baseline hash、EXPLAIN、fail-closed、清理、clean `source_fingerprint_sha256` |
| `docs/audit/doris-round4-prefix-discovery.json` | 修复前旧 exe 证据（2000-view，prefix isolated 9000 全通过 + 无 keyword 混入 172 生产/其他库 view 的 finding） |
| `docs/audit/DORIS_ROUND4_VERIFICATION.md` | 本报告 |

最终证据摘要（来自 `docs/audit/doris-round4-evidence.json`）：

```text
result.status = passed; result.exit_code = 0
summary = {total_cases:20, passed:20, failed:0, blocked:0, skipped:0}
started_at=2026-12-17T11:58:42+08:00; finished_at=2026-12-17T12:02:03+08:00
code_head=9465bf6750d4d7fbf9527ac773ac8a9f84ea6aa0 (clean worktree at this HEAD; docs/audit 按 runner 排除; dirty_files=[])
source_fingerprint_sha256=9576965d9b82c4ba48d7f89cbff1e87dd15533742af709d514751d7fd3dc989f
binary=target/debug/data2x.exe (v4); sha256=2b5abb962ca24a26457d7c4bf4734ca82a5d7e180bed10d1597e02e9fe082181; mtime=2026-12-17T11:39:24+08:00; size=33576448
runs.rs sha256=2a5ee0d0d53447fd4fb66b2b8e445d58454acc5f939bd3234a9d9d7224edf9ca
QA database=qa_r4_20261217_115844; cleanup.database_exists_after=false; tasks_remaining_after_drop=0
view scope: qa_items=2000, non_qa_items=0, pages=10; all scope: items=9000, pages=45
```

> 修复前对照证据 `docs/audit/doris-round4-prefix-discovery.json` 是旧 exe（`10:27:01`，sha `a318a0…`）的 blocked 运行：prefix-isolated 9000 全通过，但无 keyword view 实抓 `2172=2000 QA+172 其他库`；它用于证明发现与修复前后对照，不作为最终通过证据。
