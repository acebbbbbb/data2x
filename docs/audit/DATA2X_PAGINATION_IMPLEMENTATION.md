# DATA2X 列表 Cursor 分页后端实现记录（PAGE-01/02/03）

| 项目 | 值 |
|---|---|
| 状态 | **已实现**（Rust 服务端 cursor 模式 + v3 索引迁移；legacy 双模式保留） |
| 日期 | 2026-12-16 |
| 范围 | `crates/data2x-server/src/api/{pagination,jobs,runs,mod}.rs`、`src/db.rs`、`src/api/pagination_tests.rs` |
| 依据 | `docs/audit/DATA2X_API_PAGINATION_CONTRACT.md`、`docs/audit/DATA2X_API_PAGINATION_BACKEND_TODO.md`、Desktop 指南 §3 |
| 未做 | 未改 `web/**`、`.github`、CI 脚本、旧审计证据；未 commit/push；未切 UI |
| 未验证 | 真实 Doris `tasks()` 的 cursor SQL（QA Doris 不可达，已 fail-closed 503）；真实大规模 Doris 性能 |

> 本文只记录**本次已实现/已验证**的事实；未执行或不可验证项在「开放项/未验证」明确列出，不把 fake 测试说成真机 Doris 通过。

---

## 1. 修改文件

| 文件 | 变更 |
|---|---|
| `crates/data2x-server/src/api/pagination.rs`（新） | 公共游标 v1、base64url(JSON) 编解码、FNV-1a 64 指纹（与 TS 逐字节一致）、query 解析/严格白名单、日期校验与 `next_day`、`RunStatusFilter`、`PageError`/`ListError`（保留 `{error}` 加法 `code`/`field`）、`retry-after` |
| `crates/data2x-server/src/api/jobs.rs` | `JobOut.updated_at` 加法字段；`/api/jobs` 双模式；cursor 新路径：SQL 下推筛选/排序/keyset/COUNT、批量 `job_table` 装载、page/next_cursor/has_more/total envelope；旧 `permission`/handler 内部签名保留给 `api::mcp` 直接调用 |
| `crates/data2x-server/src/api/runs.rs` | `/api/runs` 双模式 + legacy 负 limit clamp；`/api/runs/all` 双模式（新 `kind=all`=table+view+chain、三源 keyset 合并、view 适配层可注入 fake、fail-closed 503）；legacy 行为保留 |
| `crates/data2x-server/src/api/mod.rs` | 声明 `pagination` 与 `#[cfg(test)] pagination_tests` |
| `crates/data2x-server/src/db.rs` | `SCHEMA_VERSION: 2 → 3`；追加 v3 `list-pagination-indexes` 迁移（13 个索引）；旧测试版本行计数断言改用 `SCHEMA_VERSION` |
| `crates/data2x-server/src/api/pagination_tests.rs`（新） | SQLite + axum HTTP 集成测试、fake view keyset、auth guard、v3 迁移/失败测试 |
| 文档 | 本文件；临时记录 `data/_testtmp/pagination-rust-notes.md` |

未新增 crate 依赖（复用已有 `base64`/`chrono`/`serde_json`/`sqlx`/`urlencoding`）。`Cargo.toml`/`Cargo.lock` 未改。

---

## 2. 双模式与兼容

`pagination=cursor` 才进入新路径；**无 `pagination`** 完全走旧 handler：

| 请求 | 行为 |
|---|---|
| `GET /api/jobs`、`GET /api/jobs?limit=1&bogus=x` | 旧裸数组 `JobOut[]`，`ORDER BY id DESC` 全量，新参数/未知参数忽略；`JobOut` 现在**加法**带 `updated_at` |
| `GET /api/jobs?pagination=cursor&...` | `{items, next_cursor, has_more, total}` |
| `GET /api/runs?limit=100` | 旧裸数组 `RunOut[]`，`id DESC`，上限 500，默认 50（旧正数行为不变） |
| `GET /api/runs?limit=-1` / `=0` | **修复**：legacy 统一 `clamp(1,500)` → `-1` 返回 1 条，不再全量；`00` 也返回 1 条（明确决定，旧 0 返回空的未记录行为被收紧） |
| `GET /api/runs?pagination=cursor&...` | `{items, next_cursor, has_more, total}`；默认排序变为 `started_at DESC, id DESC` |
| `GET /api/runs/all?from&to&kind&limit`（无 pagination） | 旧 `{from,to,kind,items}`；`kind=all` 仍只 table+view；`limit` 默认 200 / `clamp(1,1000)`；`from/to` 缺省/非法静默回退最近 7 天；`since/latest` 仍可用；view 失败仅 `warn!` 留空 |
| `GET /api/runs/all?pagination=cursor&...` | 新 envelope + 回显 `from/to/kind`；`kind=all` = table+view+chain；`from/to` 必填真实日历日；`since/latest` → 400；view 故障 → 503 |
| `pagination=其他值`（任一端点） | 400 `invalid_pagination_mode`（不是 legacy） |

旧 HTTP 层的 `Query<T>` 提取被替换为自定义解析：legacy 正常请求语义/形状不变；`limit=abc` 等旧 axum 提取器 400 改为 JSON 400（`invalid_limit`），`api::mcp` 直接调用 `jobs::list(State)` / `runs::list(State, Query<ListQuery>)` 的旧签名仍保留。旧 legacy 未知 query 仍忽略。

权限入口矩阵未改：三个 GET 仍是 `Access::Editor`，`guard` 先于 handler（新 cursor 的 400 不会绕过 401/403）。**用户行隔离未实现**：`job`/`run`/`chain` 无归属列，所有 admin/editor 共享全局数据；`run.owner` 是执行器租约，不是用户；cursor/fp 不含用户范围（v1 全局范围，与现状一致）。

---

## 3. 游标与指纹（与 TS 完全对齐）

```text
cursor = base64url_nopadding(UTF-8(JSON({
  "v": 1,
  "endpoint": "jobs" | "runs-all" | "runs",
  "sort": "<白名单>",
  "order": "asc" | "desc",
  "fp": "<16 位小写 hex>",
  "key": [标量...]
})))
```

- Rust `CursorToken` 字段顺序与 TS `encodeCursor` 相同（`v,endpoint,sort,order,fp,key`）；`base64::engine::general_purpose::URL_SAFE_NO_PAD`；解码额外要求**重新编码等于原串**（拒绝非规范尾部比特/含 `=`/含 `+` `/` 等）；长度上限 4096。
- 结构校验与 TS `validateCursorToken` 对齐：`v` 仅 1；endpoint/sort 白名单；order 仅 `asc|desc`；`runs-all` 仅 `desc`；fp 16 位小写 hex；key 1..8 个 `string|integer|null` 标量（拒绝 bool/对象/数组/浮点）。
- 先校验所有 query 白名单/limit/keyword/日期，再解码 cursor，再比对 `endpoint/sort/order/fp`；不匹配 → `400 cursor_filter_mismatch`。有效结构但 key 形状/类型不符当前 endpoint/sort → `400 invalid_cursor`。
- 指纹：`FNV-1a 64-bit`（UTF-8 字节、u64 wrapping）→ 16 位小写 hex；原文每个字段 = `UTF-8 字节长度:值` 拼接。`limit`、`cursor`、`pagination` 不参与。
- 字段序列：
  - jobs：`["jobs", keyword, status, source_id("all"|十进制), mode, sort, order]`
  - runs-all：`["runs-all", from, to, kind, status, keyword, sort, order]`（sort/order 恒 `started_at`/`desc`）
  - runs：`["runs", keyword, status, sort, order]`
- 默认值物化、trim keyword、endpoint 默认（jobs/runs/runs-all 由各自 handler 固定）与 TS `normalizeListQuery` 对齐；服务端对新路径做**严格**校验（不 clamp/不静默回退）：

Rust 单测金向量（`api::pagination::tests::golden_fingerprints_match_ts_contract`，与 `web/src/lib/__tests__/listPagination.test.ts` 逐字节一致）：

| 端点/筛选 | canonical | fp |
|---|---|---|
| jobs 默认 | `4:jobs0:3:all3:all3:all10:updated_at4:desc` | `0785f5872718beda` |
| jobs `{订单,failed,source:7,slice,tables,desc}` | `4:jobs6:订单6:failed1:75:slice6:tables4:desc` | `36eec364d099dc66` |
| jobs `{keyword:"x"}` | `4:jobs1:x3:all3:all3:all10:updated_at4:desc` | `b05ec8b7ea4086db` |
| runs-all `2026-01-01..2026-01-31, all, fail, "失败 订单"` | `8:runs-all10:2026-01-0110:2026-01-313:all4:fail13:失败 订单10:started_at4:desc` | `43da23ca587ed42f` |
| runs `{keyword:"x"}` | `4:runs1:x3:all10:started_at4:desc` | `00f6ce16c84b1a43` |

另外验证官方 FNV-1a 64 向量（`""`→`cbf29ce484222325`，`"a"`→`af63dc4c8601ec8c`，`"foobar"`→`85944171f73967e8`）、圆括号 roundtrip（中文/时间/数字混合 key）、坏 base64/坏 JSON/错版本/错 endpoint/错 sort/order/缺字段/坏 key 全部 `invalid_cursor`。

`key` 形状：
- jobs：`[sortValue, id]`（updated_at/created_at/name 为字符串；tables/id 为数字；`sort=id` 时 `[id,id]` 且相等校验）。
- runs：`[started_at 字符串, id]`；`sort=id` 时 `[id,id]`。
- runs-all：`[started_at_key, kind_rank(0 table/1 view/2 chain), id, name, raw_task_id]`（5 个标量；`raw_task_id` 仅 view 非空；长度 ≤8 与 TS 兼容；客户端不解释）。

---

## 4. PAGE-01 `GET /api/jobs` cursor

参数白名单：`pagination, limit, cursor, keyword, status, source_id, mode, sort, order`。未知/重复 → 400。`limit` 默认 50、1..200；`keyword` trim 后 0..200 Unicode 标量大（>200 → `invalid_keyword`；空串=未传）；`status` `all|enabled|disabled|failed|running`；`source_id` `all`/空/正整数（无前导 0）；`mode` `all|full|slice`；`sort` `updated_at|created_at|name|tables|id`；`order` `asc|desc`（默认 desc）。空串等于未传（与 TS normalize 的默认值对齐；`limit=` 空仍是 `invalid_limit`）。

- **排序/keyset**（全部参数绑定，排序表达式只来自 `enum JobSort`/`JobOrder` 固定片段）：
  - `sort=updated_at`→`j.updated_at`，`created_at`→`j.created_at`，`name`→`j.name COLLATE NOCASE`（仅 ASCII，非拼音序），`tables`→`(SELECT COUNT(*) FROM job_table ct WHERE ct.job_id=j.id)`，`id`→`j.id`。
  - 非 id：`ORDER BY expr <order>, j.id <order>`；id：`ORDER BY j.id <order>`。
  - keyset（非 id）：`expr <op> :v OR (expr = :v AND j.id <op> :id)`，`op` 与方向同向（desc `<`，asc `>`）；`name` 的 `<`/`=` 同样带 `COLLATE NOCASE`。`sort=id`：`j.id <op> :id`。
  - `LIMIT limit+1` 判 `has_more`；`items` 截到 limit；`next_cursor` = 当前页最后一条的 token；`has_more=false → next_cursor=null`；空结果 `items:[],next_cursor:null,has_more:false,total:0`。
- **筛选下推**：
  - `enabled/disabled` → `j.enabled=1/0`。
  - `failed/running`：`LEFT JOIN run lr ON lr.id = (SELECT MAX(r.id) FROM run r WHERE r.job_id=j.id)`，再 `lr.status='FAILED'/'RUNNING'`。按 job 自身最近一次运行（`MAX(run.id)`），不做总任务聚合；无 run 不命中。
  - `source_id` → `j.source_conn_id=?`。
  - `mode=slice` → `EXISTS (SELECT 1 FROM job_table mt WHERE mt.job_id=j.id AND mt.load_mode='slice')`；`full` → `NOT EXISTS`（无表=full）。
  - `keyword`：`instr(lower(col), ?) > 0`（`%`/`_` 字面量，不走 LIKE），匹配 `j.name`、`CAST(j.id AS TEXT)`、`'#'||CAST(j.id AS TEXT)`、`j.target_db`、任意 `job_table` 的 `source_schema/source_table/target_table`；keyword 绑定值在 Rust 做 ASCII 小写（等价 SQLite `lower` 的 ASCII 限制，非 ASCII 原样）。
- **total**：与 page 同 `FROM/WHERE`（去掉 keyset/order/limit）的 `SELECT COUNT(*)`；不数 job_table，不重复。`total` 为精确 `i64`。
- **批量装载**：取到当页 ids 后一次 `SELECT * FROM job_table WHERE job_id IN (?,...) ORDER BY job_id, id`，按 `HashMap<id, Vec<JobTable>>` 组装；`tables` 顺序仍按 `job_table.id`；空列表 `[]`。cursor 路径不再调用 `load_job`（test-only 计数器断言 `LOAD_JOB_CALLS=0`、`JOB_TABLE_BATCH_QUERIES=1`）。
- `JobOut` 保留全部旧字段并加法 `updated_at: String`（旧路径 `load_job` 也带）。

真实数据集验证：5000 jobs + ~10k job_table + 5000 run；limit=137 默认 updated_at DESC 走完 5000 条无重无漏（tie 组 100 条被页边界切开），name asc、tables desc、created_at asc、id asc 各自 limit=200 走完全量；全部筛选（enabled/disabled/failed/running/source_id/mode slice/full/组合/keyword 各字段/%/_/注入串）结果与确定性公式逐 id 对齐。另有 6-job 小数据集覆盖每种排序 asc/desc 的精确顺序（含大小写同名 NOCASE tie、同时间戳 tie、同表数 tie、无表 full）、最近运行语义（旧 FAILED → 新 SUCCEEDED 不算 failed 等）、legacy 裸数组兼容。

---

## 5. PAGE-03 `GET /api/runs` cursor

参数白名单：`pagination, limit, cursor, keyword, status, sort, order`。

- `limit` 默认 50 / 1..200（新路径）；`status` `all|ok|fail|running|stopped`：ok=`SUCCESS|SUCCEEDED`、fail=`FAILED`、running=`RUNNING|PENDING`、stopped=`STOPPED`、all 不过滤（`SKIPPED`/`PARTIAL` 只在 all 出现）。
- `keyword`：`COALESCE(job.name,'')`、`COALESCE(run.message,'')`、`CAST(run.id AS TEXT)` 的 `instr(lower(),lower(?))`；不含 trigger/status。
- `sort` `started_at`（默认）|`id`；`order` `asc|desc`（默认 desc）。`started_at`：`ORDER BY r.started_at <order>, r.id <order>` + keyset `(r.started_at <op> :ts OR (r.started_at=:ts AND r.id <op> :id))`；`id`：`ORDER BY r.id <order>` + `r.id <op> :id`。
- `total` 精确 `COUNT(*)`（同 FROM/WHERE）；`LIMIT limit+1` 判 has_more；envelope `{items,next_cursor,has_more,total}`。
- legacy 负 limit 修复见 §2；旧正数上限 500/默认 50/`id DESC`/裸数组不变。

验证：1205 条 `2026-03-15` 同日子集（其中首条 00:00:00、一条 23:59:59、其余 12:00:00）+ 相邻日/边界共 1211 条 run；`/api/runs` limit=100 走完 1211 条无重无漏、顺序 `started_at DESC,id DESC` 与 DB 逐条一致；status 四类精确 total（fail=302）；keyword job.name/message/id、`%`/`_` 字面量；`sort=id asc`、`sort=started_at asc`；legacy `limit=-1`→1 条、`0`→1 条、`7`→7 条 id 1211..1205、默认 50、`100000`→500 条、未知参数忽略、`limit=abc` 400。

---

## 6. PAGE-02 `GET /api/runs/all` cursor

参数白名单：`pagination, limit, cursor, from, to, kind, status, keyword, sort, order`（`since/latest` 识别但不支持 → 400 `unsupported_filter`；未知参数如 `source_id/page` → 400 `unknown_parameter`）。

- `limit` 默认 50 / 1..200；`kind` `all`（默认）|`table`|`view`|`chain`；新 `all` = table+view+chain（legacy `all` 仍 table+view）。`status` 同 §5。`keyword` 同 §5 长度/trim；`sort` 仅 `started_at`（缺省/显式），`order` 仅 `desc`，其他 400 `invalid_sort`/`invalid_order`。`from/to` 必填（空=missing），真实日历日（`chrono::NaiveDate` + 严格 10 位格式；`2026-02-29` 拒绝、`2024-02-29` 接受），`from <= to`；`to_exclusive = to + 1 day`（`9999-12-31` 无下一天 → `invalid_date_range`）。响应原样回显 `from/to/kind`；`total` 恒 `null`。
- **全局顺序**：`started_at_key DESC, kind_rank ASC (table=0,view=1,chain=2), id DESC, name ASC, raw_task_id ASC`。
  - table/chain `started_at_key = replace(substr(ts,1,19),'T',' ')`（本地墙钟秒，不 UTC 换算；SQL 表达式与 Rust 计算同口径）。
  - view `started_at_key = CreateTime`；`id = TaskId.parse::<i64>().ok().unwrap_or(0)`（保持旧输出规则）；`name=MvName`；`raw_task_id` 存原始 TaskId 字符串，仅用于同 (time,rank,id,name) 时的稳定 tie-break/去重（输出 JSON 不加字段）。
- **日期半开区间**：table `substr(r.started_at,1,10) >= from AND < to_exclusive`；chain 同理对 `c.ts` 且保留 `COALESCE(c.marked,1)=1`（未改 marked 语义）；view `CreateTime >= 'from 00:00:00' AND < 'to_exclusive 00:00:00'` 且 `Status IS NOT NULL AND Status <> ''`（与 legacy 跳过空 status 的可见行为一致）。
- **状态/关键字下推**：
  - table keyword：`COALESCE(j.name,'')`、`COALESCE(r.message,'')`、`CAST(r.id AS TEXT)`。
  - chain keyword：`COALESCE(k.name,'')`、`COALESCE(j.name,'')`（`c.run_id`→job）、`COALESCE(c.message,'')`、窗口文本（仅 `since_ts`/`until_ts` 都非空时 `since || ' → ' || until`，与输出 `window` 一致）、`CAST(c.id AS TEXT)`。
  - view keyword：`MvName`、`ErrorMsg`、`TaskId`（`instr(lower(COALESCE(...)), kw)`）。
- **跨源 keyset**（每个来源各自在源侧过滤 + keyset，各取最多 `limit+1` 个唯一候选，合并→排序→按完整键去重→取 limit；`has_more = 去重后合并候选总数 > limit`；`next_cursor` 取当前页最后一条）：
  - 令 cursor 为 `(T, r_c, id_c, name_c, raw_c)`，来源固定 rank `r`：
    - `r > r_c`：`started_at_key <= T`；
    - `r < r_c`：`started_at_key < T`；
    - `r = r_c`：`started_at_key < T OR (started_at_key = T AND (id < id_c OR (id = id_c AND (name > name_c OR (name = name_c AND raw_task_id > raw_c)))))`。
  - table（rank 0）：`r_c=0` 时完整式（用 `COALESCE(j.name,'')`），否则 `< T`；chain（rank 2）：`r_c=2` 时完整式（用 `COALESCE(k.name,'')`），否则 `<= T`；view（rank 1）：`r_c=0 → <= T`、`r_c=2 → < T`、`r_c=1 → 完整式`（`CAST(TaskId AS BIGINT)`、`MvName`、`COALESCE(TaskId,'')`）。
  - view 源内部对完全重复行去重；若因重复导致不足 `limit+1` 个唯一候选，会在同一 keyset 谓词下加大 LIMIT（不改变位置、不用 OFFSET）重取，上限仍不足则 fail-closed 503（不静默误判 has_more）。
- **输出 item 形状保持 legacy**：table `kind,id,job_id,name,status,total,ok,failed,started_at,finished_at,message`；chain 另 `job_name,window`、`finished_at:null`、`job_id=run_id|0`；view `kind,id,job_id:0,name,job_name,status,total/ok/failed:0,started_at,finished_at,message,ms`（未新增必填字段）。
- **view fail-closed**：需要 view（`kind=all|view`）时，无 Doris 连接/配置错误/连接失败/查询失败/8s 超时 → `503 source_unavailable`（带 `Retry-After: 5`），不返回 `items/next_cursor`。`kind=table|chain` 完全不查 `conn kind='doris'`，也不调用 view source。
- **view 适配层**：`ViewSource` trait（`fetch(ViewQuery) -> Vec<ViewRow>`），生产 `DorisViewSource` 读首个 `conn kind='doris'`、`load_cfg`、`query_rows_timeout(..., 8s)`；测试可注入 `FakeViewSource`。Doris SQL 通过严格校验后的日期字面量 + `mysql_literal` 转义（单引号/反斜杠/控制字符）拼装；cursor 时间/name/rawTaskId 也转义后插入（cursor 可被客户端改写，不直接拼接）；id 为 i64。Doris 排序/键：`CreateTime DESC, CAST(TaskId AS BIGINT) DESC, MvName ASC, COALESCE(TaskId,'') ASC`。

验证（真实 SQLite + fake view）：
- 1205 条 `2026-03-15` table run（>旧 1000 上限）：`kind=table&limit=100` 13 页走完，全部可达无重无漏；首条 23:59:59 id2、末条 00:00:00 id1；`total:null`、from/to/kind 回显。
- 日期半开边界：`2026-03-14` 含 23:59:59、`2026-03-16` 含 00:00:00；`03-14..03-15`=1208、`03-15..03-16`=1208；`from=to`、闰日 2024-02-29、非法日期/倒序/`to=9999-12-31` 全部 400 正确 code。
- chain：`marked=0` 排除；`marked=1` 3 条；按 started_at/chain id 排序；keyword 覆盖 chain.name/job.name/message/window/id（如 `23:59:59` 只命中窗口那条）；status fail 只命中 marked FAILED。
- view：本机无 Doris 连接 → `kind=all/view` 503（无 items/next_cursor）；有 Doris 配置但指向 `127.0.0.1:1` 不可达 → 503；同配置下 `kind=table` 200（不依赖 Doris）。
- fake view 跨源 tie：table id1/2、chain id1/2/3、view 4 行（含同 `TaskId=7` 两条不同 MvName；两条解析 id=0 且同 MvName，原始 TaskId `"0"`/`"abc"` 区分）在同一 12:00:00；全局顺序精确为 `chain#3(13:00), table#2, table#1, view#7 mv_b, view#7 mv_c, view#0 raw0, view#0 rawabc, chain#2, chain#1, table#3(11:00)`；limit=3 与 limit=1 逐条翻页顺序一致、无重无漏；同 id 跨 kind 都保留；view `status=ok/fail`、keyword MvName/ErrorMsg/TaskId 在 fake 源侧过滤；kind=table/chain 用会 panic 的 view fake 证明不调用 view。
- legacy `/api/runs/all`：对象键仅 `from,items,kind,to`；`kind=all&limit=1000` 仅 table 且 1000 条（旧上限）；`kind=chain` 3 条；无 Doris 的 legacy view 200 空数组；`latest/since` 可用；非法日期/未知 kind 旧行为保留；`limit=-1`→1 条。

---

## 7. 错误码/HTTP 状态（新 cursor 模式）

错误体在旧 `{"error":"..."}` 上**加法**增加 `"code"` 与 `"field"`（旧客户端仍读 `error`）；503 另带 `Retry-After: 5`。旧 legacy 路径仍用原 `ApiError` JSON（只有 `error`）。

| HTTP | code | 触发 |
|---|---|---|
| 400 | `invalid_pagination_mode` | `pagination` 存在但不等于 `cursor` |
| 400 | `unknown_parameter` | 新路径出现白名单外 query（如 `page`/`q`/`size`/`source`/`source_id` 用在 runs/all） |
| 400 | `duplicate_parameter` | 同一 query 参数重复（新路径；legacy 已知字段重复 400，未知仍忽略） |
| 400 | `invalid_limit` | 新 limit 非整数/越界（<1 或 >200）；legacy `/api/runs?limit=abc` 也是 400 |
| 400 | `invalid_keyword` | trim 后 >200 Unicode 标量 |
| 400 | `invalid_status` / `invalid_sort` / `invalid_order` / `invalid_source_id` / `invalid_mode` / `invalid_kind` | 白名单不符 |
| 400 | `missing_from` / `missing_to` / `invalid_from` / `invalid_to` / `invalid_date_range` | runs/all 必填/真实日历日/from>to/to 无下一天 |
| 400 | `unsupported_filter` | runs/all cursor 模式带 `since` 或 `latest` |
| 400 | `invalid_cursor` | 坏 base64url/JSON/UTF-8/版本/缺字段/端点/排序/order/fp 格式/key 形状或类型不符 |
| 400 | `cursor_filter_mismatch` | 结构合法的 v1 token，但 endpoint/sort/order/fp 与当前请求不一致（含跨端点复用 cursor） |
| 401 / 403 | （现有 guard 文案，无 code） | `AUTH=on` 未登录 / viewer/未知角色；guard 先于 handler 的 400 |
| 500 | （现有 `ApiError::internal`，仅 `error`） | SQLite 等内部错误 |
| 503 | `source_unavailable` | runs/all cursor 且 kind=all/view 时 Doris 无连接/配置失败/不可达/超时/查询失败（fail-closed，无 items/cursor） |

---

## 8. 迁移与索引（SCHEMA_VERSION 3）

`db.rs`：`SCHEMA_VERSION=3`；追加 `if current < 3 { ... }` 块（不动 v1/v2 已发布块）：创建 13 个索引 + `INSERT schema_migration(version=3,'list-pagination-indexes',now())`；整个过程在既有 `BEGIN IMMEDIATE` 事务内，失败 `ROLLBACK` 并由 `db::open` 返回 Err 阻止启动（`boot::init` 启动失败）。

v3 索引：

```sql
idx_job_updated_id            ON job(updated_at DESC, id DESC)
idx_job_created_id            ON job(created_at DESC, id DESC)
idx_job_source_updated_id     ON job(source_conn_id, updated_at DESC, id DESC)
idx_job_enabled_updated_id    ON job(enabled, updated_at DESC, id DESC)
idx_job_name_nocase_id        ON job(name COLLATE NOCASE, id)
idx_job_table_job_id_id       ON job_table(job_id, id)
idx_job_table_job_mode        ON job_table(job_id, load_mode)
idx_run_job_id_id             ON run(job_id, id DESC)
idx_run_started_id            ON run(started_at DESC, id DESC)
idx_run_status_started_id     ON run(status, started_at DESC, id DESC)
idx_run_status_id             ON run(status, id DESC)
idx_chain_run_ts_id           ON chain_run(ts DESC, id DESC)
idx_chain_run_status_ts_id    ON chain_run(status, ts DESC, id DESC)
```

- 旧库升级：v2（或更早）库经 `db::open` 到 3；数据保留；重复 open 幂等（`schema_migration` 每版本一行）。
- 测试：新建库版本 3 + 13 索引存在；模拟 v2（删 v3 行与部分索引）→ 重开补回、旧数据仍在；再次 open 版本行仍 3 行；用同名 view 挡住 `idx_job_updated_id` 使 v3 创建失败 → `open` 返回 Err（错误指向 v3/索引），不启动。
- **回滚限制**：v3 后旧二进制（`SCHEMA_VERSION=2`）遇到版本 3 会拒绝启动；回滚需备份恢复或兼容构建/正式 down migration，不能只换旧 exe。纯索引可 `DROP INDEX`，但不手工降级 `schema_migration`。

### EXPLAIN QUERY PLAN 证据

方法：在 5000 jobs + 10k job_table + 5000 run + 3 chain_run 的内存 SQLite 上，按**与代码相同的 SQL 形状**（绑定参数替换成典型字面量）执行 `EXPLAIN QUERY PLAN`；原始输出保存在 `data/_testtmp/pagination-explain-current.txt`、`pagination-explain-runs-current.txt`。这是 SQLite 规划器证据，不等同于真实 Doris 或生产库统计信息。

| 查询 | 计划（实际输出摘要） | 用到的索引 |
|---|---|---|
| jobs 默认页 | `SCAN j USING INDEX idx_job_updated_id` | idx_job_updated_id |
| jobs 默认 keyset | `SEARCH j USING INDEX idx_job_updated_id (updated_at<?)` | idx_job_updated_id |
| jobs COUNT 默认 | `SCAN j USING COVERING INDEX sqlite_autoindex_job_1` | UNIQUE(name) 覆盖索引 |
| jobs status=failed/running（首版 LEFT JOIN，已弃用） | COUNT: `SEARCH lr USING COVERING INDEX idx_run_status_id (status=?); SCAN j USING COVERING INDEX idx_job_name_nocase_id; CORRELATED SCALAR SUBQUERY; SEARCH r USING COVERING INDEX idx_run_job_id_id (job_id=?)` → O(status×jobs)，5000 jobs/1000 failed 时 COUNT ~10s、HTTP 单页 28.6s | 计划差（已修） |
| jobs status=failed/running（现版相关标量子查询） | `SCAN j USING INDEX idx_job_updated_id` / COUNT `SCAN j USING COVERING INDEX idx_job_name_nocase_id`；`CORRELATED SCALAR SUBQUERY 1; SEARCH r USING INDEX idx_run_job_id_id (job_id=?)`；keyset 时 `SEARCH j USING INDEX idx_job_updated_id (updated_at<?)`。同 5000 数据集 Python 实测 COUNT 0.025s、page 0.002s（JOIN 版 COUNT 9.9s） | idx_job_updated_id + idx_run_job_id_id（覆盖/相关子查询） |
| jobs enabled | `SEARCH j USING INDEX idx_job_enabled_updated_id (enabled=?)` | idx_job_enabled_updated_id |
| jobs source_id | `SEARCH j USING INDEX idx_job_source_updated_id (source_conn_id=?)` | idx_job_source_updated_id |
| jobs mode=slice | `SCAN j USING INDEX idx_job_updated_id; CORRELATED SCALAR SUBQUERY; SEARCH mt USING COVERING INDEX idx_job_table_job_mode (job_id=? AND load_mode=?)` | idx_job_updated_id + idx_job_table_job_mode |
| jobs sort=name asc | `SCAN j USING INDEX idx_job_name_nocase_id` | idx_job_name_nocase_id |
| jobs sort=tables desc | `SCAN j; CORRELATED SCALAR SUBQUERY; SEARCH ct USING COVERING INDEX idx_job_table_job_id_id (job_id=?); USE TEMP B-TREE FOR ORDER BY` | idx_job_table_job_id_id（排序需临时 B-tree，v1 未做物化表数） |
| jobs keyword | `SCAN j USING INDEX idx_job_updated_id; CORRELATED SCALAR SUBQUERY; SEARCH kt USING INDEX idx_job_table_job_mode (job_id=?)` | idx_job_updated_id + idx_job_table_job_mode（关键字仍需扫描/相关子查询，未用 FTS） |
| job_table 批量 | `SEARCH job_table USING INDEX idx_job_table_job_id_id (job_id=?)` | idx_job_table_job_id_id |
| runs 默认页 | `SCAN r USING INDEX idx_run_started_id; SEARCH j USING INTEGER PRIMARY KEY LEFT-JOIN` | idx_run_started_id |
| runs 默认 keyset | `SEARCH r USING INDEX idx_run_started_id (started_at<?)` | idx_run_started_id |
| runs status=fail | `SEARCH r USING INDEX idx_run_status_started_id (status=?)` | idx_run_status_started_id |
| runs sort=id asc | `SCAN r` + PK join（按 rowid 扫描） | 表本身 |
| runs COUNT | `SCAN r USING COVERING INDEX idx_run_job_id_id; SEARCH j USING INTEGER PRIMARY KEY LEFT-JOIN` | idx_run_job_id_id（覆盖） |
| runs/all table 日期范围 | `SCAN r USING INDEX idx_run_job; SEARCH j USING INTEGER PRIMARY KEY LEFT-JOIN; USE TEMP B-TREE FOR ORDER BY` | idx_run_job（ORDER BY 表达式与 substr 日期过滤**未命中**最优索引） |
| runs/all table status | `SEARCH r USING INDEX idx_run_status_id (status=?); ...; USE TEMP B-TREE FOR ORDER BY` | idx_run_status_id |
| runs/all chain 日期范围 | `SCAN c; SEARCH k USING INTEGER PRIMARY KEY; SEARCH j USING INTEGER PRIMARY KEY; USE TEMP B-TREE FOR ORDER BY` | 无（全表 + 临时排序） |

**结论/已知缺口**：jobs 的默认/筛选/name 排序、runs 的默认/status 排序、批量 job_table 命中 v3 新索引。`runs/all` 的 table/chain 因为使用 `substr(...)` 日期过滤和 `replace(substr(...))` 排序表达式，**未命中 v3 的 `idx_run_started_id`/`idx_chain_run_ts_id`**，目前是索引/全表扫描 + 临时 B-tree（功能正确；大数据量性能需后续优化：评估表达式索引 `(substr(started_at,1,10), replace(substr(started_at,1,19),'T',' ') DESC, id DESC)` / 存储规范化列 + v4 迁移）。未在本次临时窗口内加入表达索引（避免改动已构建/已通知迁移的 v3 版本；列为开放项）。`sort=tables` 全量排序、keyword 子串检索同样有规模化成本，需后续性能专项。

**性能修复记录（jobs `status=failed/running`）**：首版用 `LEFT JOIN run lr ON lr.id=(SELECT MAX(r.id) ...) WHERE lr.status=?`；page 查询计划正常（`SCAN j idx_job_updated_id; SEARCH lr ...`，Python 0.002s），但 `COUNT(*)` 被规划为 `SEARCH lr(status) → SCAN j → 相关子查询`，在 5000 jobs/1000 FAILED 时 Python 9.9s、debug HTTP `status=failed&limit=200` 实测 **28.6s**（`data/_testtmp/pagination-debug-big` timing）。改为等价相关标量子查询后：`EXPLAIN` 为 `SCAN j USING INDEX idx_job_updated_id`（COUNT 走覆盖/name 索引）+ `CORRELATED SCALAR SUBQUERY; SEARCH r USING INDEX idx_run_job_id_id (job_id=?)`；同 5000 数据集 Python 实测 COUNT **0.025s**、page **0.002s**；语义不变（最近一次运行 = `ORDER BY r.id DESC LIMIT 1`，仍按 job 自身不做组聚合）。**新 exe（22:58:55）实测**同一 debug-big 数据集（该副本因早先启动时恢复孤儿 RUNNING，FAILED=2000）：`status=failed&limit=200` **0.233s**（total=2000，修复前同数据 28.6s）、`status=running` 0.159s、`enabled` 0.055s、默认页 0.176s、`sort=tables` 页 0.378s（临时端口 18994，测完即停）。改后 5000-job 集成测试耗时从 582s 显著下降（见最终测试记录）。

---

## 9. 测试与验证

环境注意点：本桌面会话默认 `TEMP=C:\Users\ADMINI~1\AppData\Local\Temp\2` 下创建测试目录被拒（`create temp root: PermissionDenied` / `unable to open database file`），**不是产品代码问题**（lead 同日确认）。所有 cargo 命令前设置：

```powershell
$env:TEMP='E:\SW Upload\DATA2X Project\data2x\data\_testtmp\rust-tmp'; $env:TMP=$env:TEMP
```

Pagination 专门测试用仓库内 `data/_testtmp/pagination-tests/` 临时 SQLite，不依赖系统 TEMP。

（具体最终测试数字在收尾时更新到此处：见下节实际运行记录。）

### 已实际执行的验证（截至 22:2x）

- `cargo build --locked -p data2x-server --bin data2x` → exit 0（7m02s）；`target/debug/data2x.exe` mtime `2026-12-16 22:17:33`，size `33,478,656`。
- 首轮 `cargo test --locked -p data2x-server --lib pagination -- --nocapture` → 19 tests：12 passed / 7 failed（22:05 日志）。7 个失败分类见 §9.1；随后修产品边界与测试夹具，最终复跑结果见文末「最终测试记录」。
- QA 式临时端口 18991 + 临时 DB（**未碰 18877**）curl 冒烟（`data/_testtmp/pagination-qa-smoke.log`）：
  - 空库：`/api/jobs?pagination=cursor&limit=2` → 200 `{"items":[],"next_cursor":null,"has_more":false,"total":0}`；`/api/runs/all?...kind=table` → 200 `{from,to,kind,items:[],next_cursor:null,has_more:false,total:null}`；`/api/runs?pagination=cursor` → 200 envelope；`/api/runs/all?...kind=all|view` → 503 `{"code":"source_unavailable",...}`（无 items/next_cursor）；`/api/jobs?...&bogus=1` → 400 unknown_parameter；`pagination=foo` → 400 invalid_pagination_mode；`limit=0` → 400 invalid_limit；`kind=view&since=...` → 400 unsupported_filter。
  - 插入 3 conn/5 job/5 job_table/5 run/1 chain/1 chain_run 后：`/api/jobs?pagination=cursor&limit=2` → 200，items id [5,4]，next_cursor 可续页，page2 [3,2]，total 5；`/api/runs/all?...kind=table&limit=2` → 200 items id [5,4]，next_cursor；`/api/runs/all?...kind=chain` → 200 chain 1 条；`/api/runs?pagination=cursor&limit=2` → 200 total 5；`/api/runs?limit=-1` → 200 仅 1 条（不再全量）。
  - 冒烟服务测试后已停止（taskkill job）；未触碰 QA 18877。

### 9.1 首轮失败分类（如实记录，非最终状态）

| 失败 | 分类 | 处理 |
|---|---|---|
| `strict_limit_and_keyword_boundaries` | 测试夹具错：limit 测试输入漏写 `limit=` 前缀 | 改测试输入 |
| `calendar_day_validation_and_next_day`（`next_day("9999-12-31")` 返回 `10000-01-01`） | **真实产品边界 bug**（chrono 支持 5 位年） | `next_day` 增加 `next.year() > 9999 → None`，runs/all 返回 `invalid_date_range` |
| `schema_v3_indexes_upgrade_idempotent_and_failure_blocks_startup` | 测试夹具错：新库插 job 前未插外键 conn | 先插 2 条 conn |
| `jobs_cursor_sorting_filters_ties_errors_and_legacy`（running 期望 `[4,6]` 实际 `[6,4]`） | 测试期望错：默认 `updated_at DESC`，job6(day3) 在 job4(day2) 前 | 改期望 `[6,4]` |
| `jobs_cursor_5000_dataset_all_sorts_and_filters`（首项 id 期望 5000 实际 2800） | 测试期望错：`1+(i/100)%28` 最大更新日是 day28 的 i=2700..2799 → id DESC 首项 2800 | 改期望 id=2800/day28/tables=1 |
| `runs_all_cursor_table_chain_over_1000_same_day_and_legacy`（`job_name` 检查） | 测试期望错：table legacy 投影把 job_name 放 `name`，无独立 `job_name` 键 | 改查 `name` |
| `jobs_cursor_batch_loads_tables_without_n_plus_1`（tracing 捕获查询数=0） | 测试基础设施问题：sqlx `db.statement` 事件在测试进程 callsite interest 缓存后未捕获（非产品 N+1） | 改为 jobs.rs 线程局部 test-only 计数：`LOAD_JOB_CALLS=0` + `JOB_TABLE_BATCH_QUERIES=1`；批量 SQL 仍为单条 `IN (...)` |
| run2：`jobs_cursor_5000_dataset_all_sorts_and_filters` 在 `keyword=#42` total=111 vs 期望 1 | 测试期望错：契约 §2.3 SQL 与旧 UI `jobSearchText`/`includes` 都是 `'#'||id` 子串匹配 → 命中 id 42 + 420..429 + 4200..4299 = 111 | 改期望为 111 并断言精确 id 集；产品 SQL 不改（保持契约/旧 UI 一致） |
| timing 诊断：jobs `status=failed` limit=200 单页 28.6s（5000 jobs） | **真实产品性能 bug**（COUNT 的 LEFT JOIN 计划退化为 lr×j 相关子查询） | 改为相关标量子查询；COUNT 0.025s / page 0.002s（Python 同数据）；改了 jobs.rs → 重新 build exe + 重跑用例 |

### 最终测试记录

- `cargo fmt --all -- --check` → **exit 0**（2026-12-16 22:5x，改后已再次校验）。
- `cargo build --locked -p data2x-server --bin data2x` → **exit 0**；`target/debug/data2x.exe` mtime **2026-12-16 22:58:55**，size **33,478,656**（含 failed/running COUNT 修复）。首版 22:17:33 的同尺寸 exe 功能相同但 failed/running 慢，已被覆盖。
- `cargo test --locked -p data2x-server --lib pagination`（run4，22:59 启动）→ **19 passed; 0 failed; 0 ignored**，`finished in 42.44s`（run3 为 582.42s；修复 COUNT 后 5000-job 用例显著加速）。日志：`data/_testtmp/pagination-tests-run4.log`。
- 全量 lib：`cargo test --locked -p data2x-server --lib --no-fail-fast` → **400 passed; 0 failed; 1 ignored**，`finished in 264.13s`（含 pagination 19 项；日志 `data/_testtmp/pagination-full-lib-test2.log`）。首次全量 lib（23:07）曾 **399 passed / 1 failed**：`api::policy::tests::source_routes_match_policy_table` 的扫描器用 `split("#[cfg(test)]")` 截断源文件，我在 jobs.rs/runs.rs 前段的 test-only `#[cfg(test)]` 导致 jobs/runs 路由被漏扫；已把这 4 处改为等价 `#[cfg(all(test))]`（不动 policy.rs/产品逻辑），复跑 400 passed / 0 failed。
- **全量 `cargo test --workspace --locked --no-fail-fast` → exit 0**：lib 400 passed / 0 failed / 1 ignored（280.93s）+ `sec01_startup` 4 passed（0.56s）+ 各 bin harness 0 tests + doc 0 → **404 passed / 0 failed / 1 ignored**；日志 `data/_testtmp/pagination-full-test.log`（`Finished test profile in 13.56s`）。
- `cargo check --workspace --locked` → **exit 0**（17.65s，`data/_testtmp/pagination-check-final.log`）。
- `cargo clippy --workspace --locked -- -D warnings` → **exit 0**（1m04s，`data/_testtmp/pagination-clippy-final2.log`）。首次 clippy 仅报 4 个 `non_minimal_cfg`（`#[cfg(all(test))]`）；已在这 4 处加 `#[allow(clippy::non_minimal_cfg)]`（保留 `all(test)` 字面量让 policy 路由扫描器不截断；纯 lint 属性，无产品语义变更），复跑 exit 0。

### 全量门禁回填

| 命令 | 结果 |
|---|---|
| `cargo fmt --all -- --check` | exit 0 |
| `cargo check --workspace --locked` | exit 0（17.65s） |
| `cargo build --locked -p data2x-server --bin data2x` | exit 0；`target/debug/data2x.exe` 最新 mtime **2026-12-16 23:18:06**（cargo test 重链；size 33,478,656） |
| `cargo test --locked -p data2x-server --lib pagination` | **19 passed / 0 failed**（42.44s；run4） |
| `cargo test --locked -p data2x-server --lib --no-fail-fast` | **400 passed / 0 failed / 1 ignored**（264.13s；run2 after cfg fix） |
| `cargo test --workspace --locked --no-fail-fast` | **exit 0**；**404 passed / 0 failed / 1 ignored**（lib 400 + sec01 4；lib 280.93s + 0.56s） |
| `cargo clippy --workspace --locked -- -D warnings` | **exit 0**（1m04s；`data/_testtmp/pagination-clippy-final2.log`） |

说明：为满足 policy 路由扫描器（`split("#[cfg(test)]")`）与 clippy（`non_minimal_cfg`）两边约束，jobs.rs 3 处 / runs.rs 1 处 test-only 属性写为 `#[allow(clippy::non_minimal_cfg)] #[cfg(all(test))]`；这是纯 lint 属性、仅测试构建可见，**不改变非 test 二进制**。加该 allow 后未再改产品代码、未重新 build exe（`target/debug/data2x.exe` 保持 23:18:06；全量测试 404 passed 在加 allow 前跑出，语义等价）。冻结。

---

## 10. 开放项/未验证/风险

1. **真实 Doris 未验证**：QA Doris 不可达；`tasks('type'='mv')` 上新增的 `Status IS NOT NULL AND Status <> ''`、keyword/status/keyset 下推、`CAST(TaskId AS BIGINT)`、`ORDER BY CreateTime, CAST(TaskId AS BIGINT), MvName, COALESCE(TaskId,'')`、`LIMIT` 是否被真实 Doris 支持/语义一致，均**未在真机验证**。若 Doris 不支持某些 CAST/排序/字符串排序 collation，新 cursor 的 `kind=all|view` 目前会返回 503（fail-closed），不会静默漏数据。`TaskId` 非数字/重复/前导零/溢出在真实 Doris 的 CAST 结果可能与 Rust `.parse::<i64>()` 的 0 不同；fake 测试只验证了 Rust 侧排序/keyset 规则。真实 Doris 上需专项验证后按需修正 view SQL / v2。
2. **runs/all 性能**：如 §8 EXPLAIN，table/chain 日期范围 + 表达式排序未命中理想索引，使用 `idx_run_job`/全表 + 临时 B-tree；`idx_run_started_id`/`idx_chain_run_ts_id` 主要服务其他/单源场景。表达式索引/规范化时间列作为后续 v4 候选，本次未加（避免在已构建/已通知迁移后改变 v3 定义）。
3. **Jobs 总任务分组**：新 `/api/jobs?pagination=cursor` 返回**扁平 job 行**（父子可能跨页/分组 UI 的「父任务名命中保留全部子任务」规则不适用）；未改 `Jobs.vue`。切换 UI 前需产品决定扁平/`/api/jobs/entries`/服务端按组返回。
4. **`sort=name` 是 SQLite `COLLATE NOCASE`（仅 ASCII）**，不是前端 `localeCompare('zh-Hans-CN')` 拼音序；中文按 UTF-8 二进制序。切换 UI 前需产品确认。
5. **`sort=tables` tie-break** 是 `tables DESC/ASC, id DESC/ASC`（不是旧 UI 的 count desc 后 name asc）；分页稳定但与旧客户端排序观感不同（新路径限定）。
6. **`since/latest`**：cursor 模式明确 400 `unsupported_filter`；旧 view 卡片继续 legacy。cursor 版 latest/since 未设计。
7. **`total` for runs/all** 恒 `null`（未做跨 SQLite+Doris 精确 COUNT）；jobs/runs 返回精确 COUNT（某一时刻，翻页时可能因并发写入漂移，契约 §2.8 已说明）。
8. **用户隔离未实现**：当前无归属模型，所有 admin/editor 共享全局数据；未添加 `owner/user_id` query；未来做隔离需把谓词加入同一 WHERE/COUNT/keyset 并绑定 fp。`run.owner` 仍是执行器租约。
9. **游标签名/HMAC 未做**：v1 仅结构校验 + FNV 指纹（非安全边界，64-bit 可碰撞）；cursor 可解码（含任务名/时间/原始 TaskId），不含敏感凭据；未加密。
10. **legacy 行为的小差异**：`/api/runs?limit=abc`/`/api/runs/all?limit=abc` 由旧 axum 纯文本 400 变为 JSON 400（`invalid_limit`）；legacy 已知字段重复现在也 400 JSON；legacy `/api/runs?limit=0` 由空数组改为 1 条（安全收紧，已文档化）。
11. **更新/删除导致 cursor 漂移**：keyset 为实时尽力而为（无快照/ETag）；翻页期间新增/更新/删除可能出现移动或漏项；`total` 可能漂移。
12. **时区**：`from/to` 与 started_at_key 都是服务器本地墙钟；部署改变时区/跨夏令时会影响旧文本/游标；cursor 未带 tz 声明（契约可选增强未做）。

---

## 11. 复现命令

```powershell
cd "E:\SW Upload\DATA2X Project\data2x"
$env:TEMP='E:\SW Upload\DATA2X Project\data2x\data\_testtmp\rust-tmp'; $env:TMP=$env:TEMP
cargo fmt --all -- --check
cargo check --workspace --locked
cargo test --workspace --locked
cargo clippy --workspace --locked -- -D warnings
cargo build --locked -p data2x-server --bin data2x
# 分页专项（首轮 19 tests；最终见 §9 回填）
cargo test --locked -p data2x-server --lib pagination -- --nocapture
```
