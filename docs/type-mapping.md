# 类型映射与建表口径（MySQL / HANA → Doris）

新建同步任务时可以「自动建表」，也可以「写入已有表」。这份文档只讲两件事：
**源列类型怎么变成 Doris 类型**、**自动建表时 DDL 用什么口径**。

代码位置：

- 类型映射：`crates/data2x-server/src/ddl.rs` → `doris_type_for(c, src_kind)`
- DDL 组装：同文件 `build(&DdlInput { src_kind, target_db, target_table, columns, key_columns, buckets })`
- 源端类型名归一化：`crates/data2x-server/src/meta/mysql.rs` → `type_name(base, column_type)`
- 字段预演接口：`crates/data2x-server/src/api/jobs.rs` → `POST /api/jobs/column-map`

---

## 1. MySQL → Doris

| MySQL（COLUMN_TYPE 归一化后） | Doris | 说明 |
| --- | --- | --- |
| `TINYINT(1)`（无 unsigned） | `boolean` | MySQL 的事实布尔；BOOL/BOOLEAN 也是 TINYINT(1) |
| `TINYINT` / `TINYINT UNSIGNED` | `tinyint` / `smallint` | unsigned 升一档 |
| `SMALLINT` / `SMALLINT UNSIGNED` | `smallint` / `int` | 同上 |
| `MEDIUMINT` | `int` | 上限 16,777,215，INT 装得下 |
| `INT`/`INTEGER` / `… UNSIGNED` | `int` / `bigint` | 3,000,000,000 写进 int 会溢出成负数 |
| `BIGINT` / `BIGINT UNSIGNED` | `bigint` / `largeint` | LARGEINT 是 128 位，装得下 2^64-1 |
| `DECIMAL(p,s)` | `decimal(min(p,38),min(s,p))` | MySQL 精度最高 65，Doris 最高 38；无精度时 `decimal(38,10)` |
| `FLOAT` | `float` | 4 字节单精度 |
| `DOUBLE` / `REAL` | `double` | |
| `DATE` | `date` | |
| `DATETIME` / `TIMESTAMP` | `datetime` / `datetime(p)` | 小数秒按 `DATETIME(p)` 保留，p 上限 6；修复前曾落到 `varchar(256)` 兜底 |
| `TIME` | `varchar(32)` | 可为负、最长 838 小时，Doris 没有对应类型 |
| `YEAR` | `smallint` | 1901–2155 |
| `CHAR(n)` / `VARCHAR(n)` | `varchar(n × 放大系数)` | 见第 3 节 |
| `TINYTEXT`/`TEXT`/`MEDIUMTEXT`/`LONGTEXT` | `text` | |
| `TINYBLOB`/`BLOB`/`MEDIUMBLOB`/`LONGBLOB` | `text` | 源端 hex 后写入，不丢字节 |
| `BINARY(n)` / `VARBINARY(n)` | `varchar(n × 2)` | hex 后字符数翻倍，clamp 到 65533 |
| `BIT(n)` | `varchar(2 × ceil(n/8))` | 同上 |
| `JSON` | `json` | 不能做 key，且不写 DEFAULT |
| `ENUM(...)` / `SET(...)` | `varchar(最长成员 × 放大系数)` | |
| `GEOMETRY`/`POINT`/`LINESTRING`/… | `text` | |
| 未知类型 | `varchar(max(长度,64) × 放大系数)` | 兜底不退化成一写就截断 |

判定用的是 **COLUMN_TYPE 归一化后的名字**，不是裸的 `DATA_TYPE`：

- `tinyint(1)`、`tinyint(1) unsigned`、`int(11) unsigned` 会被区分开（MySQL 8 已废弃的显示宽度会被丢掉）；
- `varchar(32)`、`decimal(15,2)`、`enum('a','b')` 原样保留。

## 2. HANA → Doris

沿用改造前的映射（未改动行为）：整数族按宽度对应、`DECIMAL`→`decimal(p,s)`（无精度时 `decimal(38,10)`）、
`REAL/FLOAT/DOUBLE`→`double`、`TIMESTAMP`→`datetime(6)`、`SECONDDATE`/`DATETIME`→`datetime`、
`DATE`→`date`、`TIME`/`SECONDTIME`→`varchar(16)`、`BLOB/CLOB/NCLOB/TEXT`→`text`、
`BINARY/VARBINARY`→`varchar(2 × 长度)`、`BOOLEAN`→`boolean`、其余 `varchar(长度 × 放大系数)`。

## 3. varchar 放大系数

`varchar_factor()` 默认 **4**，可用环境变量 `DATA2X_VARCHAR_FACTOR`（1–4）覆盖。

原因：Doris 的 `varchar(n)` 按**字节**算，源端的 `VARCHAR(n)` 按字符算；UTF-8 下一个汉字 3 字节，
默认 4 是给 emoji（4 字节）和 sap 文本表常见的混合内容留余量。代价是存储偏大，
确定全是 ASCII 时可以调到 1。

实测（MySQL 源 `SAPDATA.ACDOCA`）：`VARCHAR(12)`→`varchar(48)`、`VARCHAR(40)`→`varchar(160)`。

## 4. 自动建表的 DDL 口径

1. **key 怎么选**：先用源表主键（`meta::primary_key` / `columns()` 里 `key == Some(true)`）；
   源表没有主键时，**不能**拿第一列当 Unique Key（实测 MATDOC/ACDOCA 会退化成 `UNIQUE KEY(MANDT)`，
   2700 万行互相覆盖只剩 1 行却报 SUCCEEDED），改用明细模型 \
`DUPLICATE KEY(前 5 个非空列，不够则前 3 列)`，并提示必须配合「全量覆盖」。
2. **列顺序**：Doris 要求 KEY 列在所有 VALUE 列之前，`build()` 会稳定重排（key 按 key 顺序，其余保持源列顺序）。
3. **key 列是文本类型**：降级成 `varchar(65533)`，否则 Doris 不允许 text 做 key。
4. **默认值**：非空列补类型默认值（字符串空串、数值 0、日期 `1970-01-02`），避免建表时 NOT NULL 无默认报错；
   `json` 列不写 DEFAULT。
5. **分布**：`DISTRIBUTED BY HASH(key 前 3 列) BUCKETS 8`。
6. **PROPERTIES**：`replication_allocation = 1`、`enable_unique_key_merge_on_write = true`。

## 5. 「是否新建表」两档语义

每张表单独设置（主表和关联子表各自一档）：

- **自动建表**（`create_table: true`）：目标表名默认等于源表名，可改；字段默认全选，
  也可只勾一部分（勾了部分字段时 `all_columns = false`，写的就是这些列）。
  运行前若目标表不存在 → 用上面第 4 节的 DDL 建表，再 stream load。
  **源表新增字段（2026-12-18）**：下次运行时若目标表已存在，会把本次实际会同步、但目标表缺少的列
  用同一套类型映射 `ALTER TABLE … ADD COLUMN … NULL` 自动补上（只增可空列，不改已有列类型、不删列；
  新增列是源主键时无法在线加为 KEY 列，会拒绝并报错；目标表是分区 MV 基表时拒绝自动 ALTER）。
  每补一列都会等它出现在目标表字段列表后再 stream load，并在运行事件里记录
  「源表新增字段 → 目标表自动加列」。
- **写入已有表**（`create_table: false`）：从 Doris 目标库里选表，按列名（不区分大小写）对齐，
  对不上的源列跳过并在界面上写明「目标表缺 N 列（…），这些列不会同步」。
  写入已有表不自动 ALTER（外部管理的表）；手工选列时只补已选映射对应的缺列，源表新增字段需先勾选。

运行闸门在 `engine/runner.rs`：目标表不存在且没勾自动建表 → 直接 FAILED，报
「目标表 … 不存在，且本表未勾选「自动建表」」，不会静默写空表。

兼容性：`create_table` 缺省为 **true**（`api/jobs.rs` 的 `#[serde(default = "default_true")]`、
DB 列 `INTEGER NOT NULL DEFAULT 1`），老客户端/老任务行为不变。

## 6. 字段预演接口

`POST /api/jobs/column-map`

```json
{ "source_conn_id": 7, "source_schema": "SAPDATA", "source_table": "ACDOCA" }
```

返回：

```json
{
  "columns": [
    { "name": "RCLNT", "source_type": "VARCHAR(12)", "doris_type": "varchar(48)", "nullable": false, "key": true, "comment": null }
  ],
  "key_columns": ["RCLNT"]
}
```

界面用它显示「源类型 → Doris 类型」，只读、不建表。DDL 预览走 `POST /api/jobs/ddl`（保存前）或 `GET /api/jobs/{id}/ddl`（已保存）。

## 7. 怎么自检

```bash
# 类型映射单测（含 unsigned 升档、tinyint(1)、text/blob/json/time、decimal clamp、json 无 DEFAULT）
cargo test -p data2x-server --lib ddl::tests

# 弹框行为审计：MySQL 源提示是否切换、字段是否换算、已有表是否同名对齐、底栏是否说明禁用原因
python tools/dialog_audit.py
```

端到端（建表 + 落数据）用一条真表跑一轮，再 `SHOW CREATE TABLE` 核对键型与 varchar 长度即可。
