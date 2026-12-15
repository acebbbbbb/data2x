# Doris 库改名 runbook：`warehouses` → `SAPDATA`（2026-12-11 实操复盘）

本文记录把 Doris 里放 SAP 数据的库从 `warehouses` 改名为 `SAPDATA` 的完整步骤与实测数字。
下次再改名（或迁移到另一个 FE）照着做即可，重点在**视图、权限、DATA2X 元数据、代码默认值**这四处，
不是 `ALTER DATABASE` 那一行。

## 1. 为什么改名前必须先清点

Doris 4.1.5 的 `ALTER DATABASE old RENAME new` 是纯元数据操作，**表和分区会跟着走、不重写数据**，
但它**不会**替你处理：

| 项 | 行为 | 后果 |
| --- | --- | --- |
| 视图 | 定义里硬编码 `internal`.`warehouses`.`T` | 改名后视图全部报 `Database [warehouses] does not exist` |
| 库外视图 | `d2x_dwd.xxx` / `dbt_demo.xxx` 里也引用该库 | 同样失效，容易漏 |
| 异步物化视图（MTMV） | QuerySql 里固化 `internal`.`warehouses`.`T`；`SHOW CREATE MATERIALIZED VIEW` 只返回 properties 字符串 | 17 个 MV 每小时刷新全报 `Database [warehouses] does not exist`，`RefreshState=FAIL`（见第 8 节） |
| 权限 | `schema_privileges` / `table_privileges` 按库名存储 | 改名后**不会**迁移，用户直接 Access denied |
| 外部系统 | BI / dbt / DATA2X / 手写 SQL | 连的是旧库名，需要各自改配置 |

改名前要产出四份清单：内部视图、库外视图、schema 级权限、表级权限，外加行数基线（改完逐一比对）。

本次实测基线（改名前后完全一致）：

| 表 | 行数 |
| --- | --- |
| ACDOCA | 121,364,250 |
| BSEG | 65,157,573 |
| ZTMM31 | 52,105,438 |
| MATDOC | 28,463,877 |
| VBAP | 5,058,112 |
| VBAK | 1,884,915 |
| MARA | 477,690 |
| T000 | 1 |

库规模：381 张 BASE TABLE + 14 个内部 VIEW、44.89 GB；分区数不变（ACDOCA 6、BSEG 6、ZTMM31 694、VBRK 4）。

## 2. 顺序（不能乱）

1. **停写**：`systemctl stop data2x`（DATA2X 容器），确认没有 RUNNING 的 run；
   把 76 个 `target_db=warehouses` 的任务 `enabled` 记下来（改完恢复）。
2. **备份**：`/data/data2x/data2x.db` + `-wal` + `-shm` + `sources.yml`，以及视图定义 JSON、
   行数基线。目录示例：`/data/data2x/backups/rename-20261211-184113/`。
3. **先 drop 全部视图**（依赖是反的：WDV_10 → WDV_9 → … → COSP），drop 失败就按依赖重试到空。
4. `ALTER DATABASE warehouses RENAME SAPDATA`。
5. **重建视图**：把 DDL 里的 `internal`.`warehouses` 替换成 `internal`.`SAPDATA`，
   内部视图建在 `SAPDATA`，库外视图建回原库（`d2x_dwd` / `dbt_demo`）。有依赖的循环重试。
6. **重建异步物化视图（MTMV）**：rename 不会改写 MTMV 里的全限定名，14 个视图建完后必须
   逐张重建（脚本见第 8 节），否则所有 MV 的每小时刷新任务持续失败。
6. **重新授权**（见第 4 节）。
7. **改 DATA2X 库**（见第 5 节），再 `systemctl start data2x`。
8. **改仓库代码默认值 + 前端默认库**，重新构建部署（见第 6 节）。
9. **验证**（见第 7 节）。

## 3. 视图清单（本次 18 个）

- 内部 14 个：`COSP`、`V_COEP_ORI`、`V_COSP_R_3S`、`V_COSP_WDV_1` … `V_COSP_WDV_11`。
- 库外 4 个：`d2x_dwd.dwd_vbak`、`d2x_dwd.dwd_so_head`、`dbt_demo.stg_bseg`、`dbt_demo.stg_bkpf`。

备份文件 `data2x/data/views_backup_18.json` 存了 18 条 `SHOW CREATE VIEW` 原文，重建时用它做文本替换，
不要凭记忆重写（视图体里有 `CAST(... AS TINYINT)`、多表 JOIN、三段全限定名，手写必错）。

## 4. 权限：Doris 4.1.5 的 GRANT 语法坑

- 可用：`GRANT SELECT_PRIV ON SAPDATA.* TO 'user'@'%'`；`INSERT` 对应 `LOAD_PRIV`；
  `SHOW VIEW_PRIV`、`ALTER_PRIV`、`CREATE_PRIV` 也都可用。
- **不可用**：`GRANT SELECT ON ...`（报 `no viable alternative at input 'grant select'`）、
  `INSERT_PRIV`（报 `Unknown privilege type insert_priv`）。
- `rename` 之后 `information_schema.schema_privileges` 仍然显示旧库名，说明权限按库名存，
  必须重新 GRANT；实测 re-grant 前查数报 `Access denied for user 'rg_probe' to database 'rgt2'`，
  re-grant 后正常。
- 本次要重授的：`app_rw`（SELECT + LOAD）、`bi_reader`（SELECT）、`CRM_USER`（SELECT + SHOW VIEW）、
  `mv_runner`（17 张表 × ALTER + CREATE，共 34 条表级权限）。

探针脚本注意：Doris 的 DDL 执行成功但 `cursor.fetchall()` 返回 `None`，包装函数若无条件解包会报
`'NoneType' object is not iterable`——**不是**语句失败；DDL 用单独的 exec 函数、不取结果。

## 5. DATA2X 生产库要改的列

`/data/data2x/data2x.db`（容器内 `/data/data2x.db`）里用 `like '%warehouses%'` 全库扫，本次命中：

| 表/列 | 行数 | 说明 |
| --- | --- | --- |
| `conn.database`（id=3「Doris 数仓」） | 1 | 连接默认库 |
| `job.target_db` | 76 | 76 个 SAP 同步任务；另有 3 个 `SRMDATA` 任务不动 |
| `data_api.sql` | 1 | 手写 SQL 里的库名前缀 |
| `catalog.schema` | 95 | 资产目录 |
| `data_health.schema` | 29,003 | 数据健康分 |
| `data_contract.schema` | 68 | 数据契约 |
| `health_alert.object` | 113 | 告警对象标识 |
| `data_anomaly.schema` | 228 | 异常检测 |

`run_event.message`（1.3 万行）是历史日志，保持原样不改。
另外 `/data/data2x/dbt/models/sources.yml` 里 `database`/`schema` 共 3 处也要改（dbt profiles 的 schema 是 `d2x_dwd`，不涉及）。

## 6. 代码默认值：统一到 `DEFAULT_DORIS_DB`

仓库里原本把 `warehouses` 写死在 mv/probe/modeling/health 等处，改名会漏。现统一为
`crate::meta::DEFAULT_DORIS_DB`（`src/meta/mod.rs`），改默认库只改这一行：

- `api/modeling.rs`、`api/probe.rs`：默认库；`api/mv.rs`：list/base/pick_db 默认库 + `parse_bases` 的 tag；
- `engine/health.rs`：`DEFAULT_MV_DB`；`engine/runner.rs`：目标库为空的报错文案；
- `modeling.rs`：`source_name_of` 把 `warehouses` 和 `SAPDATA` 都映射成 `ods`（模型分组不变）；
- 前端：`JobDialog.vue` 目标库默认为空、placeholder 取目标连接的 `database`（兜底 `SAPDATA`）；
  `api.ts` 的 6 个 `mv.*` 默认库、`Mv.vue`、`DataHealth.vue`、`DataApi.vue` 示例 SQL、`Modeling.vue`、`JobDesigner.vue` 同步改。
- 单测里的 `warehouses` 字符串（catalog/quality/metrics/lineage/mv safe_ident）是自洽 fixture，不用改。

## 7. 验证清单（本次实测）

- `show schemata` 只剩 `SAPDATA`；381 BASE TABLE + 14 VIEW；行数与基线逐张一致（见第 1 节）；
  分区数不变；14 个内部视图 `select ... limit 1` 全通；4 个库外视图全通。
- DATA2X：`/api/health` ok；`GET /api/mv` 返回 `{"conn_id":3,"database":"SAPDATA",...}`；
  部署镜像 `data2x:20261211-1856` 后 **9/9 个 cron run 全部 SUCCEEDED（target_db 全是 SAPDATA）**；
  `SRMDATA.srm_rcn_transaction_info` 任务写入 579,293 行成功。
- 前端产物 `index-DK0mVc6l.js` 与本地构建一致，`Jobs-*.js` 里含 `SAPDATA`。
- 17 个异步物化视图：`mv_infos('database'='SAPDATA')` 的 `QuerySql` 里 `warehouses` 0 处、`SAPDATA` 22–1309 处；
  `RefreshState` 全部 `SUCCESS`；`STARTS` 的分钟保持原样（`:50`，INVENTORY `:30`）；
  行数级别不变（fidoc_base 60,883,605 / ZTBI_FICO_FIDOC 61,277,754 / ZTBI_FICO_INVENTORY 52,106,931 /
  ZTBI_MM_MATDOC 24,669,217）；手动 `REFRESH MATERIALIZED VIEW` 两张轻量 MV 均 SUCCESS；
  `mv_runner` 表级授权恢复为 34 条。一条命令体检：
  `python data2x/tools/mv_rebuild_after_db_rename.py --check-only`（期望 `bad: []`、`temps: []`）。

## 8. 异步物化视图（MTMV）：rename 不改写定义，必须重建（2026-12-12 补）

改名完成后 Mv 页面全部失败、每小时 :50 的刷新任务报 `Database [warehouses] does not exist.(line N, pos P)`。
根因与普通视图同类但更隐蔽：

- MTMV 的 `QuerySql` 和 `BaseTableInfo` 里存的是硬编码的 `internal`.`warehouses`.`T`，
  `ALTER DATABASE ... RENAME` 是纯元数据操作，**不会**改写它们；
- `SHOW CREATE MATERIALIZED VIEW` 只返回 properties 字符串（不含 `AS SELECT`），
  定义只能从 `mv_infos('database'='SAPDATA')` 的 `QuerySql` 取——所以改名前清点视图时最容易把它漏掉。

### 8.1 修改定义只有一条路：建临时 MV + 原子替换

- `ALTER MATERIALIZED VIEW ... AS ...` 不支持，4.1.5 报 `mismatched input 'AS' expecting {'REFRESH','RENAME','REPLACE','SET'}`；
  `REPLACE` 只能跟 `WITH MATERIALIZED VIEW`。
- 流程：用 `SAPDATA` 定义建 `tmp_mv_fix_<小写名>`（`BUILD IMMEDIATE` 先灌好数据，避免替换后空窗）→
  等 `RefreshState=SUCCESS` → `ALTER MATERIALIZED VIEW 旧 REPLACE WITH MATERIALIZED VIEW 临时 PROPERTIES('swap'='false')`。
  `swap=false` 是把临时 MV 改名为旧名并删除旧 MV（默认 `true` 是互换名字）。对有下游 MV 依赖的对象也实测成功。
- 建临时 MV 必须原样带上：原 `STARTS` 的分钟（未来时间，过去时间报 `starts time must be greater than current time`）、
  原桶数 `DISTRIBUTED BY RANDOM BUCKETS <n>`、`PROPERTIES("replication_num"="1","workload_group"="wg_mv")`
  （单 BE 必须 1 副本；有 `enable_nondeterministic_function=true` 的要保留）。
- **原为 `FOLLOW_BASE_TABLE` 的必须显式写 `PARTITION BY (分区列)`**，否则建出来退化成 `SELF_MANAGE`（每小时全量刷新）。

### 8.2 必须串行，不能并发（实测 OOM）

第一次把 9 个大 MV 一次性并发 BUILD，fidoc_base 直接失败：

```text
MEM_LIMIT_EXCEEDED ... tracker:<Memtable#Load>, peak used 11.07 GB, current used 11.07 GB,
process memory used 20.21 GB, limit 20.21 GB, soft limit 19.20 GB, sys physical 31.09 GB
```

改成逐个串行后（脚本 `data2x/tools/mv_rebuild_after_db_rename.py`）17 个 MV 全部成功：
大对象 `fidoc_base`（6 分区 60.9M 行）2 分 17 秒、`ZTBI_FICO_FIDOC`（61.3M 行）3 分 32 秒、
`ZTBI_MM_MATDOC`（24.7M 行）2 分 02 秒；其余 14 个秒级到 1 分钟内。全部 17 个串行总耗时约 12 分钟。

### 8.3 替换会带走表级授权，必须补 GRANT

`REPLACE ... swap=false` 删掉旧 MV 时，`mv_runner` 在旧 MV 上的表级 `ALTER`/`CREATE` 授权一并消失。
本次 17 张 × 2 = 34 条重新 GRANT（`GRANT ALTER_PRIV/CREATE_PRIV ON SAPDATA.<mv> TO 'mv_runner'@'%'`），
`information_schema.table_privileges` 恢复 34 行。

### 8.4 本次结果与一个已知偏差

- 17/17 成功：`QuerySql` 里 `warehouses` 0 处、`SAPDATA` 22–1309 处；`RefreshState=SUCCESS`；
  `STARTS` 分钟保持（多数 `:50`，INVENTORY `:30`）；无 `tmp_mv_fix_*` 残留；手动刷新 SF 两张轻量 MV 均 SUCCESS。
- **偏差**：`ZTBI_FICO_INVENTORY` 重建后是 `SELF_MANAGE`（原 `FOLLOW_BASE_TABLE`，694 个分区）。
  用 `PARTITION BY (ZDATES)` 重建报 `Unable to find a suitable base table for partitioning ...
  invalid plan node is LogicalGenerate`；但同样列做无 JOIN 的简单 SELECT 可以建成 `FOLLOW_BASE_TABLE`，
  说明是 4.1.5 对该多表 JOIN 查询的分区跟踪限制，不是列类型问题。
  影响：每小时全量刷新 52.1M 行（实测单次构建 2–3 分钟），数据正确，只是比原来分区增量更耗资源；
  要恢复分区增量需升级 Doris 或改写该 MV 查询，单独评估。

### 8.5 工具与体检

```bash
python data2x/tools/mv_rebuild_after_db_rename.py --old-db warehouses --new-db SAPDATA --dry-run  # 看要建哪些
python data2x/tools/mv_rebuild_after_db_rename.py --old-db warehouses --new-db SAPDATA           # 串行重建
python data2x/tools/mv_rebuild_after_db_rename.py --check-only                                  # 体检
```

下次改名务必在清点阶段就跑 `select Name, QuerySql from mv_infos('database'='<新库>')`
确认没有残留旧库名，再开始改名——MV 和普通视图一样会坏，但坏得更晚（等每小时刷新任务才暴露）。
### 8.6 顺手发现的第二个坑：健康巡检会被临时 MV 污染（2026-12-12 上午）

重建临时 MV 会被 DATA2X 的定时健康巡检（`engine/health.rs`，默认每 900s 一轮）当成监控对象采样；
建成后临时 MV 被 REPLACE 改名，旧名字再也不会出现在 `mv_infos()` 里 → 那一份 `state=INIT`
红样本永远是该对象的「最新样本」，告警按 6 小时提醒间隔反复推送（本次用户 07:59 收到的
`mv:tmp_mv_fix_ztbi_sd_customerbalance` 就是 01:56 建临时 MV 时留下的幽灵）。

- 已清掉生产 `data_health` 10 行 + `health_alert` 20 行，备份在
  `/data/data2x/backups/health-tmp-cleanup-20261212-084558.json`。
- 代码修复：采样时跳过 `INIT` 瞬态（失败会变 `FAIL`/`SCHEMA_CHANGE`，不会漏报）；
  对「最新样本非绿、但本轮已不在 `mv_infos()` 里」的对象补一条绿色 `GONE` 终态样本，
  让 `evaluate()` 走恢复路径关告警；列表页 SQL 过滤 `state='GONE'` 不再展示。
- 自查 SQL（在 `/data/data2x/data2x.db` 上执行）：
  `SELECT tbl,state,status,MAX(ts) FROM data_health WHERE kind='mv' GROUP BY 1,2,3 HAVING tbl LIKE 'tmp%';`

## 9. 回滚

`ALTER DATABASE SAPDATA RENAME warehouses`（同样先 drop 视图），再用备份的视图 JSON（把 `SAPDATA` 换回
`warehouses`）重建、重授权限，最后把第 5 节的列改回去。数据本身不动，所以回滚风险低；
真正的风险是**忘了改外部系统**导致它们连旧库名。
