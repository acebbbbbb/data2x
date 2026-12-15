# v0.12.9：按源类型动态化 + MySQL→Doris 映射 + 建表开关 + MCP 接入

日期：2026-12-11

## 1. 背景

用户原话（2026-12-11）：

> DATA2X 新建任务完全只按 HANA 逻辑，MySQL 源根本设置不了；要根据源连接动态变化界面。
> 现在同步在 Doris 没有目标表，问系统是否有 MySQL 字段类型与 Doris 的转换关系，没有就要加；
> 新建任务时要能同步建表，字段类型映射要准确；表可以多个，字段也可以选择；
> 上面要有「是否新建表」选项，勾选才自动建表并选择同步字段，不勾选要能选 Doris 里已有目标表。

拆开是三个独立缺口，第三个最隐蔽：

1. **界面写死 HANA**：schema 默认 `SAPHANADB`、过滤条件提示「写 HANA 的 WHERE」、
   同步模式固定「按条件全量 / 按列切片」。选 MySQL 源时这三处全是错的。
2. **MySQL 没有类型映射**：`ddl.rs` 的 `doris_type()` 只按 HANA 类型名匹配，MySQL 的字面量
   要么掉进 `varchar(len * 4)` 兜底（`BIGINT UNSIGNED`、`JSON`、`BIT`、`MEDIUMTEXT`），
   要么语义错（`TINYINT(1)` 当整数存，布尔语义丢失）。
3. **建表开关不存在**：native 引擎发现目标表不存在时会自动建表，但弹框既不暴露这个开关、
   也不能选「写入已有表」、更不能选字段——用户只能事后去 Doris 手动改。

## 2. 后端

### 2.1 类型映射按方言分流（`src/ddl.rs`）

`doris_type(c)` 拆成 `doris_type_for(c, src_kind)`，内部转 `hana_doris_type` / `mysql_doris_type`；
`is_mysql_kind()` 认 `mysql|mariadb|tidb`。`DdlInput` 首字段新增 `src_kind: &str`，
`build()` 用它选方言。MySQL 侧的规则：

| MySQL | Doris | 说明 |
| --- | --- | --- |
| `TINYINT(1)`（无 unsigned） | `boolean` | 布尔语义，默认值 `0` |
| `TINYINT UNSIGNED` | `smallint` | 防溢出升档 |
| `SMALLINT UNSIGNED` | `int` | 同上 |
| `MEDIUMINT` | `int` | 24 位塞进 32 位 |
| `INT/INTEGER UNSIGNED` | `bigint` | 同上 |
| `BIGINT UNSIGNED` | `largeint` | 同上 |
| `DECIMAL(p,s)` | `decimal(min(p,38), min(s,p))` | 超 38 截断 |
| `FLOAT` / `DOUBLE`、`REAL` | `float` / `double` | — |
| `TIME` | `varchar(32)` | MySQL TIME 可负、可到 838 小时，Doris `time` 存不下 |
| `YEAR` | `smallint` | — |
| `TINYTEXT…LONGTEXT` | `text` | — |
| `TINYBLOB…LONGBLOB` | `text` | 源端按 hex 编码落 TEXT |
| `BINARY(n)` / `VARBINARY(n)` | `varchar(n*2)` | hex 后每字节 2 字符 |
| `BIT(n)` | `varchar(2*ceil(n/8))` | 同上 |
| `JSON` | `json` | 不写 DEFAULT（Doris json 不支持默认值） |
| `ENUM/SET` | `varchar(len*factor)` | — |
| `GEOMETRY…` | `text` | WKB hex |

`varchar_factor` 默认 4（`DATA2X_VARCHAR_FACTOR` 可设 1..4），原因写在 `docs/type-mapping.md`：
Doris varchar 按字节计，源端按字符计，中文场景 ×4 才不截断。

### 2.2 MySQL 元数据保留修饰（`src/meta/mysql.rs`）

原来只取 `DATA_TYPE`，`unsigned`、`(1)`、精度全丢。现在取 `COLUMN_TYPE` 交给 `type_name()`：
整数族只保留有意义修饰（`TINYINT(1)`、`INT UNSIGNED`、裸 `INT`——MySQL 8 已废弃显示宽度），
其它原样大写（`VARCHAR(32)`、`DECIMAL(15,2)`、`ENUM('A','B')`）。`BIT` 的 `length` 取位宽。

### 2.3 建表开关

`JobTable.create_table: bool`（serde 默认 `true`，老库/老客户端行为不变），
持久化到 `job_table.create_table`（`ensure_columns` 自动加列，`save_tables` 18 列）。
运行期闸门从「目标表不存在一律拒绝」改为：

- `create_table=true` → 放行，交给 `native_spec` 用源列 + 映射自动建表；
- `create_table=false` → 直接失败，文案：`目标表 x.y 不存在，且本表未勾选「自动建表」；先建表或勾上自动建表再跑`。

### 2.4 新接口 `POST /api/jobs/column-map`

入参 `{source_conn_id, source_schema, source_table}`，返回：

```json
{"columns":[{"name":"RCLNT","source_type":"VARCHAR(12)","doris_type":"varchar(48)",
             "nullable":false,"key":true,"comment":"客户端"}],
 "key_columns":["RCLNT"]}
```

弹框拿它渲染「字段 → Doris 类型」清单，AI 也能通过 MCP 的 `d2x_column_map` 调同一个 handler。

### 2.5 MCP 接入（`src/api/mcp.rs`，新）

`/mcp` 单端点，JSON-RPC 2.0 over Streamable HTTP，17 个工具，鉴权复用 `api_key`（`Authorization: Bearer`），
两档范围：`mcp`=只读、`mcp:write`=可建/改/删/跑/启停；每次 `tools/call` 落 `mcp_audit`。详见 `docs/mcp.md`。

## 3. 前端（`src/components/JobDialog.vue`）

- **源类型动态化**：schema 默认 HANA→`SAPHANADB`、MySQL→连接里的 `database`、否则首个 schema；
  新增「源库 / 源 schema」下拉（此前根本没有，只能靠自动推断）；过滤条件文案与 placeholder 随源类型变；
  「按列切片」只对 HANA 显示，非 HANA 显示「切片计划目前只对 HANA 源实现」。
- **每张表一张卡片**：分段控件「自动建表 / 写入已有表」。
  自动建表 = 目标表名输入 + 字段多选（列名 · 源类型 → Doris 类型，主键/非空徽标，全选/清空，N/M 计数）；
  写入已有表 = Doris 目标表下拉 + 按列名（不区分大小写）对齐，提示「同名对齐 13/449 列；目标表缺 436 列（…），这些列不会同步」。
- **多表**：「添加同步表」加独立表；HANA 源保留「关联子表」。
- **底栏**：禁用时用 `saveIssue` 说明原因（任务名空 / 没主表 / 每表必须有目标表 / 已有表一列没对上），
  `sheet-body` 加 `padding-bottom`，实测内容底 911px < 底栏顶 919px，不压边。
- **竞态与事件顺序**：`loadSchemas` 加 `schemasSeq` 序号丢弃过期响应；
  `select` 的 `@change` 显式传 `$event.target.value`（`v-model` 与 `@change` 顺序不保证，曾出现选了目标表却不对齐）。

## 4. 验证（都是实测数字）

- `cargo test -p data2x-server --lib ddl` → 11 passed（6 个 HANA 旧用例 + 5 个 MySQL 新用例）；
  `meta::mysql` → 2 passed。
- 端到端：源 `warehouses.T000`（1 行）→ 目标 Doris `warehouses._verify_t000_auto`，`create_table=true`，
  `POST /api/jobs/281/run` → run 1886 `SUCCEEDED`；`SHOW CREATE TABLE` 确认 `MANDT varchar(48) NOT NULL`、
  `MTEXT varchar(400) NOT NULL DEFAULT ""`、`UNIQUE KEY(MANDT)`、`replication_allocation 1`、`COUNT(*)=1`。
- `tools/dialog_audit.py` → 11 断言全 PASS（含 `backdropFilter=none`、胶囊 999px、对齐文案、底栏不压内容）。
- `tools/mcp_audit.py` → 27 断言全 PASS（握手/清单/鉴权/越权/闭环），`mcp_audit` 落 30 行。

## 5. 兼容性与影响面

- 老任务 `create_table` 迁移为 1（生产库 76 条全部 =1），行为与改造前一致；老客户端不传该字段时默认 `true`。
- 目标表已存在时不会重建（DDL 只在 `table_exists=false` 分支执行）。
- 字符列按 ×4 放宽会让新建的 Doris 表更宽：HANA 侧口径未变，MySQL 侧首次接入；
  想贴合实际字节可设 `DATA2X_VARCHAR_FACTOR=1`（代价是非 ASCII 截断风险）。
- `/mcp` 不在 `/api` 前缀下，不经过 session 中间件，自己校验 api_key；`auth_on=false` 的开发模式下放行。

## 6. 已知边界

- 切片计划仍只对 HANA 实现（MySQL 走条件全量）。
- 「写入已有表」只按列名对齐，不做类型推断；目标表缺的列直接不同步，不报警。
- MCP 只有 tools（无 resources/prompts/SSE），无状态，`d2x_update_job` 是整体覆盖。
- 未对真实 SRM MySQL（192.168.180.106:8970）跑过 `column-map`——本地无口令，用 Doris FE 的 MySQL 协议口验证了通路；
  等用生产账号登录后选一张表确认，异常类型再补规则。
## 7. 二次修复：SRM 首次真实同步失败（2026-12-11 下午）

用户报「MySQL-SRM生产同步报错」（运行 #7236，`srm_rcn_transaction_info`），错误两条：

1. `先删除再写入` 但 WHERE 为空 / 含子查询，拼不出删除条件；
2. `[DATA_QUALITY_ERROR] column(rcn_transaction_id) values is null while columns is not nullable`（11143 行）。

### 7.1 根因一：原生引擎把数值/日期列当二进制 hex 写入（`engine/source.rs`）

Doris 错误日志的 `src line` 是决定性证据：`[3130303030 NULL DELIVER 31313036 … 323032342D30362D3131 …]`——
`rcn_transaction_id`(INT)=10000 变成 `3130303030`、`TRANSACTION_DATE`(DATETIME) 变成 hex，而 varchar 列是明文。
源表 `COUNT(*)=COUNT(rcn_transaction_id)=579292`，排除源端 NULL。

原因：`stream_mysql` 用 `character_set()==63` 判定二进制，但 MySQL 文本协议下 INT/DATETIME 列的 charset 同样是 63，
值又以 `Value::Bytes` 返回，于是走了 `hex_upper`。Doris 把 hex 文本解析成 NULL → 非空列报 DATA_QUALITY_ERROR。

修法：新增 `CellKind{Text,Number,Binary}` 与 `mysql_cell_kind(ColumnType, charset)`（按列类型判断，数值→Number、
日期时间→Text、BIT/GEOMETRY→Binary，其余才看 charset），`stream_mysql` 回调多传一份 `&[CellKind]`，
`mysql_cell(buf, value, kind, first)` 按 kind 分派。新增 4 个单测（数值原样、DATETIME 引号文本、VARBINARY 仍 hex）。

### 7.2 根因二：DATETIME/TIMESTAMP 落成 varchar(256)（`ddl.rs`）

`mysql_doris_type` 缺 DATETIME 分支，掉进 `varchar(max(len,64)*4)` 兜底。新增分支：按 `DATETIME(p)` 的精度
给 `datetime` / `datetime(p)`（p 上限 6），新增单测 `mysql_datetime_keeps_fractional_seconds`。

### 7.3 根因三：「先删除再写入」与「自动建表」互斥（`engine/runner.rs`）

首次运行时目标表还不存在：删旧行的 `DELETE`/`TRUNCATE` 先执行并失败（`Table [...] does not exist`），
整表直接 FAILED，永远走不到 `native_spec` 的建表逻辑。

修法：删除分支以循环里已有的 `exists` 为前置条件——`Some(c) if exists` 才删，`else if exists` 才 TRUNCATE；
表不存在时记 info「目标表还不存在（本表勾了自动建表，稍后建表），跳过清空/删除」后继续。
同时保留上一轮改动：WHERE 为空 + 无断点分片 → `TRUNCATE` 全量覆盖；WHERE 含子查询 → 仍拒绝并给可执行文案。

### 7.4 验证（本地实例 + 真实 SRM 源 + 真实 Doris 目标）

- `cargo test -p data2x-server --lib -- ddl::tests mysql_cell_tests` → 16 passed。
- Job A：`srmdb.srm_rcn_transaction_info` → `SRMDATA._verify_rcn_fix`，`WHERE rcn_transaction_id <= 50`、
  `delete_before=true`、`create_table=true`。首次运行（表不存在）→ `SUCCEEDED`，47 行；目标表
  `rcn_transaction_id int(11) NOT NULL`、`TRANSACTION_DATE datetime`，值 `2024-06-14 00:00:00` 等真实日期；
  再跑一次仍 47 行（DELETE 分支幂等）。
- Job B：`srmdb.srm_base_exchange_rate` → `SRMDATA._verify_rate_full`，无 WHERE、`delete_before=true`。
  首轮自动建表 + 跳过清空 → 2342 行；次轮 TRUNCATE 后重灌 → 仍 2342 行（不翻倍）。
  列类型：`exchange_rate decimalv3(15,6)`、`exchange_rate_date date`、`created_time datetime`，无 hex。
- 测试对象（两个 `_verify_*` 表、两个临时任务）与本地验证库均已清理。

### 7.5 生产升级注意

本次修复前用旧映射建出来的 MySQL 同步表，DATETIME/TIMESTAMP 列是 `varchar(256)`、数值列虽然正确但语义偏松。
升级到新镜像后：写入不再报错，但**日期仍是字符串**。要拿到真实类型，把这些表 `DROP` 掉，再让任务以
`create_table=true` 重跑一次（会按新映射重建）。

## 8. 运行环境：Doris 库改名 `warehouses` → `SAPDATA`（2026-12-11 晚）

用户要求把 Doris 里放 SAP 数据的库改名，DATA2X 的连接、76 个任务、元数据都要跟着改。已执行完成：

- Doris 4.1.5 实测 `ALTER DATABASE warehouses RENAME SAPDATA` 可用（纯元数据，分区随库走）；
  381 张表 + 14 个内部视图改名后行数与基线逐张一致（ACDOCA 121,364,250 / BSEG 65,157,573 / ZTMM31 52,105,438 …）。
- 18 个视图（14 内部 + 4 个在 `d2x_dwd`/`dbt_demo` 的库外视图）改名前 drop、改名后按替换后的 DDL 重建；
  权限按库名存储不会自动迁移，已重新 GRANT（`GRANT SELECT_PRIV ...`；`GRANT SELECT` 在 4.1.5 会报语法错）。
- DATA2X 生产库改名相关列全部更新：`conn.database` 1、`job.target_db` 76、`data_api.sql` 1、
  `catalog.schema` 95、`data_health.schema` 29003、`data_contract.schema` 68、`health_alert.object` 113、
  `data_anomaly.schema` 228；`run_event.message` 历史日志不动。
- 代码：新增 `meta::DEFAULT_DORIS_DB = "SAPDATA"`，mv/probe/modeling/health/runner 的默认库全部引用它；
  前端 JobDialog 目标库默认取目标连接的 `database`，其余页面的 `warehouses` 默认值改 `SAPDATA`。
- 部署镜像 `data2x:20261211-1856`，容器 healthy；部署后 **9/9 个 cron run SUCCEEDED**（target_db 均为 SAPDATA），
  `GET /api/mv` 默认库为 SAPDATA，SRM 任务写入 579,293 行。
- 完整步骤 + GRANT 语法坑 + 视图/权限影响面见 `docs/doris-db-rename.md`（含回滚方案）。
- 需要用户侧跟进的：BI / 自建 SQL 等外部系统若写死 `warehouses`，要各自改成 `SAPDATA`。
## 9. Doris 库改名后遗症：17 个异步物化视图（MTMV）刷新全部失败（2026-12-12 凌晨）

改名后 Mv 页面全部失败：`tasks(type=mv)` 每小时 :50 的刷新任务报 `Database [warehouses] does not exist`，
17 个 MTMV 的 `RefreshState` 全为 `FAIL`（失败时间 22:50 / 23:50 / 00:50）。

根因：`ALTER DATABASE ... RENAME` 只改库/表元数据，不改写 MTMV 的 `QuerySql` 和 `BaseTableInfo` 里
硬编码的 `internal`.`warehouses`.`T`；`SHOW CREATE MATERIALIZED VIEW` 只返回 properties，
定义只能从 `mv_infos()` 取，所以第 8 节清点视图时漏掉了它。

修复（Doris 侧，无需改 DATA2X 代码）：逐张用 `SAPDATA` 定义建临时 MV（保留原桶数/调度分钟/属性，
`FOLLOW_BASE_TABLE` 的补 `PARTITION BY`，`BUILD IMMEDIATE`），成功后
`ALTER MATERIALIZED VIEW 旧 REPLACE WITH MATERIALIZED VIEW 临时 PROPERTIES('swap'='false')` 原子替换，
替换后重新 GRANT `mv_runner` 的 34 条表级 ALTER/CREATE。

- 第一次 9 个并发 BUILD 打爆单 BE 内存（`MEM_LIMIT_EXCEEDED`，process memory 20.21 GB / limit 20.21 GB），
  改为串行后 17 个全部成功，总耗时约 12 分钟（fidoc_base 2m17s / FIDOC 3m32s / MATDOC 2m02s）。
- 验证：17/17 `RefreshState=SUCCESS`，`QuerySql` 中 `warehouses` 0 处、`SAPDATA` 22–1309 处，
  `STARTS` 分钟不变，手动 `REFRESH MATERIALIZED VIEW` 两张轻量 MV 均 SUCCESS，无临时 MV 残留。
- 已知偏差：`ZTBI_FICO_INVENTORY` 重建为 `SELF_MANAGE`（原 `FOLLOW_BASE_TABLE`/694 分区）——
  4.1.5 对该 JOIN 查询做 `PARTITION BY (ZDATES)` 报 `Unable to find a suitable base table for partitioning`；
  现为每小时全量刷新 52.1M 行（约 2–3 分钟/次），数据正确，后续再评估是否升级或改查询恢复分区增量。
- 工具：`data2x/tools/mv_rebuild_after_db_rename.py`（`--dry-run` / 串行重建 / `--check-only`）；
  完整操作手册见 `docs/doris-db-rename.md` 第 8 节。

## 10. 健康巡检的幽灵告警：临时 MV 的 INIT 样本永不过期（2026-12-12 上午）

现象：用户 07:59 收到【数据健康·红】`mv:tmp_mv_fix_ztbi_sd_customerbalance` 状态 INIT。
Doris 侧 17 张 MV 全部 NORMAL、无 `tmp_mv_fix_*` 对象，告警来自 DATA2X 自己的采样历史。

根因：01:39–01:56 用「临时 MV + REPLACE」重建 17 张 MV，重建期间健康巡检采样到临时 MV
（`State=INIT`，判红）；随后临时 MV 改名成正式 MV，旧名字不再出现在 `mv_infos()`，
于是该名字唯一那条 INIT 红样本成了永远的最新样本。`evaluate()` 取每个对象 MAX(ts) 判定，
所以每 6 小时（`ALERT_REMIND_SECS`）重复告警，共 10 个孤儿对象、20 条 health_alert。

修复：
- `engine/health.rs`：`is_building_state()` 跳过 INIT 瞬态；`gone_mv_sample()` +
  `closed_mv_samples()` 给「最新样本非绿但对象已消失」的对象补绿色 `state=GONE` 终态样本，
  让 evaluate 走 `record_recovery` 关告警（否则对象消失后告警永远无法恢复）。
- `api/datahealth.rs`：`LATEST_SQL` 过滤 `state <> 'GONE'`，列表页只展示仍存在的对象。
- 生产数据清理：删 `data_health` 10 行（`kind='mv' AND tbl LIKE 'tmp_mv_fix_%'`）+
  `health_alert` 20 行；清理前备份 `/data/data2x/backups/health-tmp-cleanup-20261212-084558.json`。
  清理后 LATEST_RED=0、LATEST_TOTAL=85（17 MV + 68 表）。
- 测试：`cargo test -p data2x-server --lib` 171 passed（新增 `init_mv_is_transient_not_sampled`、
  `gone_mv_sample_is_green_and_marks_state`）。

教训：**「新增监控对象」和「临时对象」相遇时，必须定义对象的消失语义**。
只给「出现」写采样、不给「消失」写终态，告警就没有恢复路径；而建临时对象（MV/表/视图）
这种常规操作会顺手制造幽灵。

## 11. 17 个 MV 重建后 FIDOC 每小时刷新 OOM：BE 内存账与缓存调优（2026-12-12 上午）

现象：`ZTBI_FICO_FIDOC` 自重建后按「隔一次失败」刷：04:50 / 06:50 / 08:50 失败，
03:50 / 05:50 / 07:50 成功，每次跑到 `Progress=16.67% (1/6)` 被 BE 内存仲裁杀掉：

```
[MEM_LIMIT_EXCEEDED]Cancel Top Memory task: Memory(Used=5.83 GB, Limit=16.00 GB, Peak=10.29 GB).
because process memory used exceed limit. in backend 192.168.140.57, os physical memory 31.09 GB.
process memory used 20.27 GB, limit 20.21 GB
```

根因：不是错峰、不是 MV 重建写错。BE 常驻 9.5 GB（jemalloc 5.7 + 页面缓存约 3 GB）+ FIDOC
单分区刷新峰值 10.3 GB ≈ `mem_limit` 65% = 20.21 GB，正好顶到上限；09:07 / 09:22 无其它
MV 刷新时手工 `REFRESH` 也一样 OOM。`mem_limit` 不敢再抬（FE 同机 `-Xmx8g`，31.09 GB 机
已无 OS 余量），所以改为压 BE 缓存：

- `be.conf`（备份 `be.conf.bak-20261212-0945`）追加 `storage_page_cache_limit = 5%`、
  `row_cache_mem_limit = 5%`（原默认 20%），`systemctl restart doris-be`（36 秒恢复）。
- 效果：BE 空闲 jemalloc 5.72→1.63 GB，FIDOC 刷新 **09:44:05–09:47:29 SUCCESS 3m24s**；
  40 条同步 run 无失败（ACDOCA 一个任务耗时从 ~90s 拉长到 3.5 分钟但成功）。
- 同时把 FIDOC 刷新时间从 `:50` 挪到 `:10`（`ALTER MATERIALIZED VIEW ... REFRESH AUTO ON
  SCHEDULE ... STARTS "..."` 4.1.5 支持，不用重建），避开 16 个 MV 同时刷新。

Doris 4.1.5 相关限制实测：BE 配置**不能**动态改（无 `ADMIN SET BACKEND CONFIG`、BE HTTP
`/api/update_config` 404），只能改 `be.conf` + 重启；`ALTER MATERIALIZED VIEW` 只认
`REFRESH/RENAME/REPLACE/SET`，`SET` 语法是 `SET ("k"="v")`。

详见 `docs/doris-be-memory-tuning.md`。

### 11.1 缓存调优后 10:10 自动刷新仍失败：写入 memtable/flush 抢内存（补充）

`:10` 的自动刷新 FAILED，0/6，27 秒，错误换了形态：查询只用了 4.54 GB，却连 14.65 MB 都预留不到。

```
[MEM_LIMIT_EXCEEDED]Query ... process memory is exceeded, and there is no cache now.
And could not find task to spill ... Query memory usage: 4.54 GB, limit: 16.00 GB,
reserved size: 0, try to reserve: 14.65 MB, wg info: ... wg_mv ...
```

BE 日志同刻证据：`memtable_memory_limiter.cpp:343] reached hard limit, load mem: 14.32 GB,
memtable writers num: 8, active: 719.31 MB, queue: 0, flush: 13.62 GB`；`daemon.cpp:232]
process memory used 16.09 → 16.82 GB, limit 20.21 GB`。刷新是 `query type: LOAD`（SELECT + 写 MV 表），
真正吃内存的是 DATA2X 写入的 memtable：`:02` AUSP 全量 8,218,246 行、`:11` VBPA 3,537,895 行的
flush 在 HDD（`/data` 在 `sda`，`ROTA=1`）上要 8 分钟以上才落盘，把 `:10` 全占了；10:10 当分钟
写入只有 12 万行，说明是积压而非当下任务。

最终方案：① 调度 `:10` → `:30`（两个大写入点之间、早于 `:50` 的 16 MV 波次）；
② `/usr/local/bin/mv_refresh_watchdog.sh` + crontab `*/10 * * * *` 失败重试看门狗
（RefreshState≠SUCCESS、无 RUNNING/PENDING、BE RSS ≤ 9 GB 才重试，日志
`/var/log/mv_refresh_watchdog.log`；仓库副本 `tools/doris_mv_refresh_watchdog.sh`）。
实测 10:20:23 触发 → 10:23:29 SUCCESS 186s，6/6。

验证（2026-12-12 11:30，新调度首次自动刷新）：`tasks` 记录 `11:30:01 SUCCESS`、COMPLETE、
`100.00% (6/6)`、`DurationMs=182357`（182 s）；`RefreshState=SUCCESS`；看门狗没有新增触发；
BE RSS 平静 4.2–4.5 GB，刷新期间 11:31:03 峰值 **19.80 GB**（limit 20.21 GB，余量仅约 400 MB），
11:32 起回落；DATA2X 健康样本 10:47 / 11:02 / 11:17 / 11:32 连续绿，`LATEST_RED=0`。
结论：`:30` 成立，但属「大概率成功 + 看门狗兜底」，根治仍需降低每小时全量写入量。
## 12. 数据健康假告警：MATDOC「滞后 1 天 12 小时」（2026-12-12 中午）

告警原文：`【数据健康·红】table:SAPDATA.MATDOC 数据滞后 1 天 12 小时（契约上限 1 天 12 小时）`，
时间 2026-12-12 12:02:46。表数据其实是新鲜的，是**契约选错了新鲜度列**。

证据链：

| 侧 | 事实 |
| --- | --- |
| DATA2X | job 201（`51 * * * *`，BUDAT 近两天全量）最近 6 次全 SUCCEEDED，11:51 写 22,308 行 |
| Doris | MATDOC 28,471,062 行，AEDAT 为 `00000000`/空的有 28,390,977 行（99.72%），MAX(AEDAT)=20261211 |
| Doris | MAX(CPUDT)=20261212，MAX(CONCAT(CPUDT,CPUTM))=20261212115027，当天 5,884 行 |
| HANA 源端 | MATDOC 43,592,054 行，AEDAT 无 NULL，同样 99.72% 是 `00000000`，MAX(AEDAT)=20261211 |
| HANA 源端 | MANDT=800 共 28,476,492 行；CPUDT=20261212 的 6,154 行 AEDAT 全是 `00000000` |

结论：**AEDAT 为空是 SAP 源端本来的状态（初始值 00000000），不是 ETL 丢列**。
健康巡检按列名优先级把 AEDAT 选成新鲜度列，而 AEDAT 的最大值天然停在 20261211，
于是每天中午 12:00 前后必然穿过 36h 阈值，误报一次（历史上只有 12-12 这一次红，因为
之前 AEDAT 最大值也在当天；12-11 到 12-12 跨天后才露出来）。

改动（`crates/data2x-server/src/engine/health.rs`）：

1. 新鲜度 SQL 支持「日期列,时间列」复合列：`SELECT MAX(CONCAT(`CPUDT`, `CPUTM`)) ...`，
   14 位值由 `parse_ts` 按 `%Y%m%d%H%M%S` 解析，判断精确到秒。
2. 新增 `date_only_grace()`：8 位纯日期（`20261212`，`00000000` 除外）滞后从当天 24:00 起算，
   消除日期粒度每天中午必穿 36h 阈值的误报；带时间的值不享受宽限。
3. `pick_date_col()` 优先级改为 `CPUDT, ERDAT, AEDAT, FKDAT, BUDAT, ...`，命中 CPUDT 且表里
   有 CPUTM 时自动返回 `CPUDT,CPUTM`（ERDAT 同理配 ERZET）。

生产数据：`data_contract` id=21（MATDOC）`date_col` 由 `AEDAT` 改为 `CPUDT,CPUTM`
（`seed_contracts` 是 `ON CONFLICT DO NOTHING`，手工改过的契约不会被覆盖，所以必须显式 UPDATE）。

验证：镜像 `data2x:20261212-1220` 12:29:32 重启（重启前无 RUNNING run，前后 3 条 run 全成功）；
新容器首轮采样 12:44:28 → `data_health` MATDOC `green`，`health_alert` 记 `green`「已恢复」
（fired_at 1797050672），`latest_red=0`（17 MV + 68 表全绿）。
单元测试 173 passed（新增 `date_only_values_get_end_of_day_grace`、`pick_date_col_pairs_entry_time_column`）。

影响面：已有 68 条契约的 `date_col` 不变（只有 MATDOC 手工改），新表才会走新优先级；
4 条用 AEDAT 的契约里 BKPF/EKKO/EKPO 保持不动（EKKO/EKPO 没有 CPUDT，BKPF 的 AEDAT 是当天的），
它们以后会吃到日期宽限，不再每天中午穿阈值。

详见 `docs/data-health-freshness.md`（新鲜度算法、date_col 选法、已知坑、自查命令）。
## 13. ZTBI_FICO_FIDOC 每小时刷新失败：BE 内存配置调整（2026-12-12 傍晚）

症状：DATA2X 数据健康从 12:30 起反复报「mv:ZTBI_FICO_FIDOC 最近一次刷新失败」（黄/红，16:31:21 用户收到的那条）。
`tasks('type'='mv')` 里 12:30、13:30、13:40、13:50、14:30、16:30 全部 FAILED，`1/6` 处 60–85 秒被杀；
同一分钟看门狗（`*/10`，`/usr/local/bin/mv_refresh_watchdog.sh`）重试基本成功（12:40/14:00/14:40/16:40 SUCCESS）。

错误原文（两种形态，均 MEM_LIMIT_EXCEEDED）：

```
[MEM_LIMIT_EXCEEDED]Cancel Top Memory task: Memory(Used=5.84 GB, Limit=16.00 GB, Peak=10.29 GB).
because process memory used exceed limit. process memory used 20.22 GB, limit 20.21 GB.
```

根因（不是错峰、也不是页面缓存）：

1. FIDOC 每次刷新 `RefreshMode=COMPLETE`，按 `PARTITION BY (GJAHR)` 逐区 insert（`refresh_partition_num` 默认 1）；
2. 单个分区 p_2026 约 12.0M 行 × 61 列、查询体 30+ JOIN，未压缩 memtable ≈ 10 GB；
3. `load_process_max_memory_limit_percent=50` → load 侧硬上限 10.1 GB，日志 `reached hard limit, load mem: 10.19 GB`；
4. `memtable_flush_running_count_limit=2` 只允许 2 个 flush 并发，HDD 上落盘慢，flush 排队 9.11–13.62 GB；
5. 查询侧 10.3 GB + 常驻 3.5–4.9 GB + memtable 排队 → 进程从 4.85 GB 爬到 20.22 GB 被杀（16:30）；
   18:30 成功那轮也到 19.23 GB，只差约 1 GB。18:40 单分区刷新 FAILED（20.24 GB）证明单区即顶格。

变更（`/data/doris/apache-doris-4.1.5-bin-x64-noavx2/be/conf/be.conf`，备份 `be.conf.bak-20261212-184551`）：

| 参数 | 改前 | 改后 |
| --- | --- | --- |
| `mem_limit` | 65%（20.21 GB） | **70%（21.76 GB）** |
| `memtable_flush_running_count_limit` | 2 | **6** |
| `load_process_max_memory_limit_percent` | 50 | **45** |

`systemctl restart doris-be` 约 30 秒恢复；18:35 起 32 条 DATA2X run 全部 SUCCEEDED（无失败）。

验证（新配置）：

| 操作 | 结果 | 峰值进程内存 |
| --- | --- | --- |
| 单分区 `REFRESH ... PARTITION(p_2026)` | **SUCCESS 27.1 s** | 15.48 GB |
| `REFRESH ... AUTO`（5 个 stale 分区） | **SUCCESS 127.2 s，`100.00% (5/5)`** | 14.85 GB（余量 6.9 GB） |

注：Doris 4.1.5 无运行时改 BE 配置的通道（`ADMIN SET BACKEND(S) CONFIG`、`ALTER SYSTEM SET BACKEND CONFIG`、
`SET GLOBAL` 均失败；BE `/api/update_config` 404），只能改 `be.conf` 重启。

风险：BE 21.76 GB + FE RSS 5.8 GB + OS 在 31.09 GB 机器上余量不大，**不要再把 mem_limit 调到 75%**；
看门狗 `:30` 失败兜底继续保留。

详见 `docs/doris-be-memory-tuning.md` 第 11 节。
19:30 新配置下首次自动刷新：`19:30:01 SUCCESS`，`100.00% (6/6)`，171 s，RefreshState=SUCCESS，
看门狗未触发，DATA2X 19:32:56 采样 green、`LATEST_RED=0`。20:30 那轮同样 SUCCESS（238 s、6/6、峰值 20.78 GB、49 次硬限等待、看门狗未触发、20:33:41 采样 green）。但进程峰值 21.08 GB / 硬限 21.76 GB（余量 0.68 GB，97%），
仍属「大概率成功 + 看门狗兜底」；根治建议见 `docs/doris-be-memory-tuning.md` 第 12.1 节
（首选把 FIDOC 改成只刷当前年分区，单分区峰值实测 15.48 GB；其次把 AUSP/VBPA 每小时全量重灌降频）。

## 14. 刷快照 cron 失败 307 次：脚本里还写着 warehouses（2026-12-13 晚）

症状：告警群收到「例程失败：刷快照 已连续失败 295 次（每 6 小时提醒一次）」，日志 `data/refresh_snaps-20261213.log` 末尾
`mysql.connector.errors.ProgrammingError: 1049 (42000): errCode = 2, detailMessage = Unknown database 'warehouses'`。

根因：12-11 的 Doris 库改名后，DATA2X 主服务、前端、76 个任务都改了，但**镜像里 `/app/tools/*.py` 这套运维脚本没改**：
`refresh_snaps.py` 里 `DB = "warehouses"`；同链路的 `verify_sync.py`、`refresh_table.py`、`build_inventory_mv.py` 也有硬编码。
`/app/tools` 是 Dockerfile `COPY tools ./tools`（第 130 行）烘进镜像的，所以只 `podman cp` 进容器不持久，必须重建镜像。

影响：`ZTBI_MAT_PROP_SNAP` 从 12-11 19:30 起 2 天没更新（477,663 行），它是 `ZTBI_FICO_INVENTORY` 的输入；
22:30 那轮 INVENTORY 刷新吃到新快照后，行数从 52,106,931 → 52,298,387，`max(ZDATES)=20261213`。

改动（`data2x/tools/`，全部改成可用 env 覆盖）：

| 文件 | 改动 |
| --- | --- |
| `refresh_snaps.py` | `DB = os.environ.get("DATA2X_DORIS_DB", "SAPDATA")` |
| `refresh_table.py` | `DSN`/`database` 默认 SAPDATA，换表/删表 SQL 去掉 `warehouses.` |
| `verify_sync.py` | `database="SAPDATA"` |
| `build_inventory_mv.py` | 全文件 warehouses → SAPDATA |
| `docker/crontab` | 两条例行任务的作业号/参数更新（见第 15 节） |

验证：`refresh_snaps.py --dry-run` → `would refresh ZTBI_MAT_PROP_SNAP <- ZTBI_MAT_PROP (477768 rows)`；实跑 exit 0、1.0 s，
`ZTBI_MAT_PROP_SNAP 477768 行`、`ZTBI_BATCH_PROP 实体表，无需刷新`。

## 15. 对账 cron 每天失败：401 + 作业号不存在 + 占位符未渲染（2026-12-13 晚）

`/data/.cron_notify.json` 里 `verify.consec_fail=10`，03:14 的日志显示三个叠加问题：

1. 2026-12-05 上线登录后，脚本裸调 `/api/*` → 401；
2. 参数 `--jobs 97,98,99,113,114` 是旧任务号，任务层重建后早已不存在（job 表从 166 起）→ 404；
3. `where_condition` 里的 `:months3_begin` 等占位符没渲染，原样发给 HANA → 400。

修复：

- 新建服务账号 `cron_verify`（role=editor），凭据写 `/data/data2x/.verify_creds.json`（600，容器内 `/data/.verify_creds.json`）；
- 新增 `tools/_d2x_auth.py`（登录 + cookie + `urlopen`）和 `tools/_d2x_params.py`（复刻 `engine/params.rs` 的 time_params，外加 `to_doris()`）；
- `verify_sync.py` / `refresh_table.py` 的 HTTP 调用改走 auth helper，HANA 计数走 `render(where)`，Doris 计数走 `to_doris(render(where))`；
- `--jobs` 默认与 `docker/crontab` 都换成 18 个当前底表任务；`--max-table-rows` 从 2000 万降到 200 万；
- 容差从 `max(60, n/10000)` 改为 `max(1000, n/500)`（吸收整点重灌的窗口边界漂移）。

验证：2026-12-13 22:35 容器内实跑 18 张，**1 分钟、exit 0、0 张不一致**；明细（HANA vs Doris）：
VBAK 97,906/97,983、VBAP 262,359/262,703、VBKD 1,063,666/1,063,732、VBPA 3,546,530/3,546,782、
VBRK 955,417/955,423、VBRP 236,147/236,147、EKKO 357,996/357,983、EKPO 797,358/797,314、
EKET 796,609/796,566、KNVV 81,856/81,856、MVKE 868,487/868,487、ZTSD_BP_EXT 21,987/21,987、
KNVP 407,816/407,817、MATDOC 23,486/23,469、JCDS 1,363,561/1,365,397、BKPF 670,901/670,891、
AUSP 8,226,605/8,230,555、MARA 477,768/477,768。

部署：镜像 `data2x:20261213-2236`（22:39 重启，容器 healthy）；容器内 `/app/tools/*`、`/etc/cron.d/data2x` 与仓库 md5 一致；22:40 cron 自动跑了一轮刷快照（exit 0、1.1s、`consec_fail` 归 0）。`/data/.cron_notify.json` 里 verify 的 `consec_fail=10` 已按手工验证结果复位为 0（附 note 字段），明天 04:00 起重新计数。

注意：`admin/admin` 默认口令仍然可用，尚未强制改密；`cron_verify` 口令是随机生成的，只存在凭据文件里。

## 16. 清掉 SAPDATA 里 19 张空的 `*__probe` 表（2026-12-14 上午）

来源：`tools/refresh_table.py` 的单表重建走「灌进 `<T>__probe` → `ALTER TABLE <T> REPLACE WITH TABLE <T>__probe`」原子换表；
失败时脚本按设计保留探针表供复查。历史上 19 次刷新在「建表成功、灌数没开始/没写入」就失败，于是留下 19 张 0 行的空壳，
线上表一根手指都没动。

核查（全部实测）：

- 19 张 `*__probe` 全部 `count(*)=0`；对应正式表都在且有数（AUSP 8,232,391 … VBRP 4,872,961）；
- 无任何引用：`mv_infos('database'='SAPDATA')` 的 QuerySql 里 `__probe` 命中 0、`information_schema.views` 命中 0、
  平台 sqlite（`job_table.target_table`/`job.target_db`/`data_contract`/`data_health`）命中 0；删除时 `tasks('type'='mv')` 无 RUNNING/PENDING。

处置：`drop table SAPDATA.<T>__probe` ×19（AUSP/BKPF/BUT000/EKET/EKKO/EKPO/KNVP/LIKP/LIPS/MAKT/MARA/MARM/MBEW/MCHA/MVKE/VBAP/VBKD/VBRK/VBRP），
复查 `right(TABLE_NAME,7)='__probe'` = 0；SAPDATA 基表 381 → 362。

防复发（`tools/refresh_table.py`）：

- 开跑前若 `<T>__probe` 已存在且为 0 行 → 先 `drop table if exists` 再建；
- 灌数失败时若探针表为 0 行 → 直接删除（有数据仍保留，供 `--swap-only` 复查）。

## 17. MV 分区跟踪（FOLLOW_BASE_TABLE）实验：可行但不能用，已回滚（2026-12-15）

需求（12-15 07:3x）：把 `ZTBI_FICO_INVENTORY`、`ZTBI_MM_MATDOC` 改成 FOLLOW_BASE_TABLE 分区刷新；MATDOC 用 MJAHR 分区、INVENTORY 用 ZDATES 前四位年份。

**结论：不成立，已回滚，两张 MV 维持单分区 SELF_MANAGE 全量刷新。**详细文档见 `docs/mv-partition-tracking.md`。

三个硬发现：

1. **创建即失败**：直接建带 `PARTITION BY (ZDATES)` 的 MV 报 `partition column is not in group by or window partition by, [Unsupported plan operate in track partition, the invalid plan node is LogicalGenerate]`。
   根因是 ZTMM31/MBEW 的 join key MATNR 有倾斜值，Nereids 注入 `SaltJoin` → `explode_numbers(16)` 加盐计划（计划里的 `LogicalGenerate` 节点不在分区跟踪白名单）。
   唯一有效绕法：**同一个 mysql 会话**里先 `set skew_value_threshold=1000000;` 再 CREATE（`mysql -e set` + 另起 `mysql < ddl` 是两个会话，无效）。`disable_nereids_rules='SALT_JOIN'` 等全部无效。
2. **自动增量退化成全量**：受控实验（LIST 分区基表 + 单分区基表 join）证明「单分区基表任何一次写入 → MV 全部 3 个分区都判过期（COMPLETE 3/3）」，而分区基表变更才是 `PARTIAL 1/1`。
   本环境两张 MV 的基表里 MCHA(:04)/MBEW(:08)/MAKT(:14)/LFA1(:29)/T001L(:33)/T001W(:39) 都是单分区且**每小时整表重灌**，ZTBI_MAT_PROP_SNAP 每 10 分钟 TRUNCATE+INSERT → 每小时必然全量失效。生产实测：换名后第一次 AUTO 就是 695/695 个分区、16 分钟，再刷还是 695 个。
3. **单 MTMV 线程放大伤害**：`job_mtmv_task_consumer_thread_num=1`，697 分区长任务把生产 `:50` 波次 15 个 MV 堵了 20 分钟，FIDOC 的 `:30` 也被推迟。比现在「单分区全量 209 秒」更差。

实验过程与回滚（生产 140.57）：

- 08:24–08:43 建 `ZTBI_FICO_INVENTORY__new`（697 日分区）首次全量构建：`SUCCESS 697/697`，`DurationMs=977675`（16 分 17 秒），行数 52,397,231 与旧 MV 一致，BE 峰值约 6.9 GB（逐分区内存很低）。
- 08:44 双改名换正名（旧 MV → `__old`，调度挪 2030）；随后 `REFRESH ... AUTO` 退化为 COMPLETE 697/697（21 分钟），`SyncWithBaseTables=0`。
- 09:37 用 `CANCEL MATERIALIZED VIEW TASK <taskId> ON <mvName>` 取消，双改名回滚旧 MV，手动全量 `SUCCESS 1/1 DurationMs=208828`（208.8 秒）、行数 52,397,231、`SyncWithBaseTables=1`，调度 `STARTS '2026-12-15 10:30:00'`。
- 09:44 删除实验体 `ZTBI_FICO_INVENTORY__new`、临时库 `tmp_mvtest2/3`；复查 17 张 MV 全部 `RefreshState=SUCCESS`。

顺带确认的可复用事实：

- 分区级手工刷新很快：`REFRESH MATERIALIZED VIEW SAPDATA.ZTBI_FICO_INVENTORY PARTITION(p_20250101, p_20250102)` → `SUCCESS | PARTIAL | 100.00% (2/2) | DurationMs=2534`（2.5 秒）。
- Doris 4.1.5 不支持把 MV 改 MANUAL（`mismatched input 'MANUAL'`），`REFRESH COMPLETE` 不取消 `ON SCHEDULE`；停调度只能改 `STARTS` 到远未来或 drop。
- MV 改名不破坏分区跟踪（受控实验改名后仍 `PARTIAL 1/1`）；`SyncWithBaseTables=0` 是「基表又有新变更」的正常瞬时状态。

将来要用，前置条件是把「每小时整表重灌」的小基表改成真增量/变化才写（详见 `docs/mv-partition-tracking.md` 第 6–7 节）。
