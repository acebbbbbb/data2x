# DATA2X 列表分页后端待办清单（未实施）

> 配套契约：`docs/audit/DATA2X_API_PAGINATION_CONTRACT.md`（下称「契约」）。
> 状态：**全部为实现待办，不是已完成项**。本轮仅交付契约、`web/src/lib/listPagination.ts` 及其 29 个 Vitest 用例；后端代码、DB 迁移、索引、真实/大规模集成测试均未执行。当前 `HEAD=e4cf1138deaefd2234ccff2753d9c7f8b94c11dd` + 工作区（核查时刻 2026-12-16 19:05 +08:00）。
> 目标：在不破坏旧调用方的前提下，为 `/api/jobs`、`/api/runs/all`、`/api/runs` 增加显式 `pagination=cursor` 模式；修掉 `runs?limit` 负值无限制与大集静默截断风险。

---

## 0. 完成定义（先写清，避免把半成品当完成）

- [ ] 三个端点带 `pagination=cursor` 时满足契约 §2 全部不变量；不带该参数时旧响应/旧语义逐字节兼容（旧数组、旧 `{from,to,kind,items}`、旧 `kind=all` 不含 chain、旧 limit 默认值/上限）。
- [ ] Jobs 新路径返回 `updated_at`；`failed/running` 是权威最近一次运行（不再依赖 `api.runs.list(80)`）；`keyword/status/source_id/mode/sort/order` 全在 SQL 内完成；`total` 正确或明确 `null`。
- [ ] Runs/all 新路径 `kind=all` = table+view+chain；跨源 keyset 稳定无重无漏；单日/单类超过 1000 条仍能继续翻；view 源不可用 → 503 而不是静默少数据。
- [ ] Runs 新路径支持 cursor/status/keyword/sort/total；legacy 负 `limit` 不再全量返回。
- [ ] 游标指纹与 `web/src/lib/listPagination.ts` 完全一致（中文/默认值/日期/排序字段有金向量测试）。
- [ ] 新索引进入版本化迁移（`SCHEMA_VERSION: 2 → 3`），旧库可升级；回滚限制已写入发布说明（见 §3.3）。
- [ ] 契约 §2.7 的权限入口矩阵不回归；若「用户隔离」是验收项，则完成对应归属模型与多用户 SQL 测试，否则必须在报告保持「未实现用户隔离」。
- [ ] TESTS 矩阵（§4）全部有结果；未执行的明确标注未执行，不能用 Mock/纯函数替代真实 DB/Doris 结论。

---

## 1. P0 实施清单（按依赖顺序）

### P0-1 Rust 侧公共游标/指纹/校验模块（先做，避免三端点各写一份）

**改哪里**：新建 `crates/data2x-server/src/api/list_page.rs` 或在 `api/runs.rs` 同级建 `pagination.rs`，由 `api/mod.rs` 声明；`jobs.rs`/`runs.rs` 引用。不要复用前端文件名造成跨语言混淆；建议 `api/pagination.rs`。

**做什么**：

1. 常量：`DEFAULT_LIMIT=50`、`MAX_LIMIT=200`、`KEYWORD_MAX=200`、`CURSOR_VERSION=1`、`CURSOR_MAX_LEN=4096`。
2. `CursorToken { v:1, endpoint, sort, order, fp, key: Vec<Scalar> }`；手写 base64url 编解码（或现有依赖中已有的 URL-safe base64；不要新增重量级依赖；不带 padding），严格拒绝：
   - 非法字符/长度、非法 UTF-8、非法 JSON、非对象；
   - `v != 1`、endpoint 未知、sort 不在 endpoint 白名单、order 非 asc/desc、`runs-all` 非 desc；
   - `fp` 非 `^[0-9a-f]{16}$`、`key` 非数组/为空/超过 8 项/含对象或非有限值。
3. 与 TS 对齐的规范化：trim keyword、Unicode 标量 ≤200、状态/排序/来源/模式/kind 白名单、`runs-all` 真实日期 `NaiveDate` + `from <= to`、`limit` strict（新路径非法→400；legacy 各自保持旧行为）。**服务端不能依赖客户端夹取**。
4. 与 TS 相同的 `canonical_filter_string` 与 FNV-1a 64-bit（UTF-8 bytes，`u64` wrapping；字段序列见契约 §2.7），`fp = format!("{hash:016x}")`；Rust 测试固定金向量（至少 jobs 默认、jobs 中文 keyword+source+mode+tables、runs-all 日期/kind/status/keyword、runs sort=id/order=asc），并把这些向量同步写进 TS 测试/注释，防两套实现漂移。
5. 错误类型/响应：给 `ApiError` 增加 503 构造（或 `ApiError::new(StatusCode::SERVICE_UNAVAILABLE, ...)`）；400 文案与契约 §2.2 对应；可加法 `code` 字段但不要改旧 `{"error": ...}` 提取路径。
6. 新路径 query 白名单校验：对未知/重复参数 400；legacy 路径不要调用这套严格校验（保持原样忽略未知）。

**验收**：

- `cargo test -p data2x-server pagination`（或实际模块过滤）覆盖：roundtrip、错版本/错 endpoint/错 sort/错 order/坏 base64/坏 key、中文 UTF-8、过期 fp、limit/排序/筛选变化、legacy 不受影响。
- TS/Rust 金向量相同；`limit` 不参与 fp；`cursor` 本身不参与 fp。

---

### P0-2 `GET /api/jobs` 新 cursor 模式

**文件**：`crates/data2x-server/src/api/jobs.rs`（主），`api/pagination.rs`（公共），`db.rs`（索引，见 P0-5）。

**改动**：

1. `routes` 保持 `GET /api/jobs`；handler 增加 `Query<JobsListQuery>`（或 `RawQuery` 后统一解析）。**先判断 `pagination`**：
   - 无 `pagination` → 走现有 `list` 行为，原样返回 `Json<Vec<JobOut>>`（不要改 `ORDER BY id DESC`、不要加默认 limit、不要改 JobOut 旧字段）；
   - `pagination=cursor` → 新 envelope；其他值 → 400。
2. `JobOut` 加法 `updated_at: String`；`load_job`（旧路径）也补上（从 `job.updated_at` 取），旧客户端忽略新字段。`created_at` 保持原样。
3. `ListQuery` 新参数：`limit`、`cursor`、`keyword`、`status`、`source_id`、`mode`、`sort`、`order`。白名单/默认见契约 §2.3：
   - status：`all|enabled|disabled|failed|running`；failed/running 用最新 run（`MAX(run.id)`）状态，按 job 行判断，不聚合总任务；
   - source_id 正整数；mode `all|full|slice`（`slice` = EXISTS slice 行；`full` = NOT EXISTS，空 tables 算 full）；
   - sort `updated_at|created_at|name|tables|id`；order `asc|desc` 默认 desc；tie-break `j.id` 同向。
4. **禁止字符串拼 SQL 白名单值**：用 enum + `match` 选固定 SQL 片段/表达式；所有用户值绑定 `?`。`keyword` 用 `instr(lower(...), lower(?)) > 0`（不是 LIKE 拼接），匹配字段见契约 §2.3（name/id/#id/target_db/任意 job_table 的 source_schema/source_table/target_table）。
5. 查询实现：
   - 基础 WHERE（status/source/mode/keyword）→ 用于 page 与 COUNT；keyset 仅加在 page；
   - `LEFT JOIN run lr ON lr.id = (SELECT MAX(r.id) FROM run r WHERE r.job_id = j.id)`；最新一次运行状态；
   - `ORDER BY` + `LIMIT limit+1`；取前 limit 条；`has_more = rows.len() > limit`；从最后返回项编码 cursor（`key=[sortValue,id]`）；
   - 页内 ids 一次 `job_table WHERE job_id IN (...)` 批量装载，按 `job_id,id` 分组组装 `tables`（顺序同旧 `ORDER BY id`）；不要再逐条 `load_job` 造成 N+1。
   - `total`：`SELECT COUNT(*)` 同一基础 WHERE（去掉 keyset/order/limit）；可返回精确数字；若决定不计数则 `null`，但禁止用 `items.len()`。
6. Cursor 校验：解码 → endpoint/sort/order/fp 与本次规范化过滤比较 → 不符 400；不要用旧 cursor 的 key 重新解释。

**验收**：

- 第一页/下一页/最后一页/空结果；`has_more/next_cursor` 互斥；`total` 与同筛选全量 COUNT 一致。
- 同 `updated_at`/同 `name`/同 `tables` 的多个 job 跨页不重不漏（`id` tie-break 生效）。
- 每个筛选项单独与组合：enabled/disabled/failed/running、source_id、mode full/slice、keyword 中文/`#id`/表名/`%`、纯 `_` 字面量；非法值 400；`pagination` 缺省仍旧数组且 `ORDER BY id DESC`。
- 大 job 集（≥5,000 条 + 每任务若干 tables）基准；第一页延迟/载荷记录；不要只在 20 条上测。
- 分组兼容性检查：确认新 API 返回扁平行；不通过此测试就不应让 Jobs UI 切换（契约 §3.10/§6）。

---

### P0-3 `GET /api/runs/all` 新 cursor 模式（最大风险项）

**文件**：`crates/data2x-server/src/api/runs.rs`（主），`api/pagination.rs`，可能拆 `api/runs_all.rs` 或 view 适配层；`db.rs` 索引。

**必须同时满足**：

1. **legacy 不动**：无 `pagination` 时继续当前 `all` 全逻辑（含 `kind=all` 只 table+view、limit 1..1000、from/to 回退、since/latest、view 失败留空）。不要将新行为复用为旧默认。
2. **新路径参数严格**：`pagination=cursor`；limit 1..200 默认 50；`from/to` 必填真实日期且 `from<=to`；`kind` 白名单 all/table/view/chain；status 白名单 all/ok/fail/running/stopped；keyword 长度/字面量；`sort/order` 仅 `started_at/desc`（或不传）；`since/latest` → 400 `unsupported_filter`；未知参数 400。
3. **新 all 包含 chain**：`kind=all` 查询 table + view + chain；`kind=table`/`view`/`chain` 仅该源。新路径 `kind=all` 不再由 UI 三次查询补 chain。
4. **日期边界统一为半开区间**：Rust `NaiveDate` 校验 and `to + 1 day`；table/chain 用 `substr(ts,1,10) >= from AND < to_exclusive`；view 用 `CreateTime >= 'from 00:00:00' AND < 'to_exclusive 00:00:00'`；from/to 原样回显；不得做 UTC 转换（契约 §2.6）。
5. **状态/关键字下推**：
   - 状态映射严格按契约 §2.4：ok `SUCCESS|SUCCEEDED`、fail `FAILED`、running `RUNNING|PENDING`、stopped `STOPPED`、all 不过滤；
   - keyword 按各来源指定字段（table: job name/run.message/run.id；view: MvName/ErrorMsg/TaskId；chain: chain name/target job name/message/window/id），`instr(lower(...), lower(?))` 字面子串，`%`/`_` 不转义成通配；
   - 状态/关键字必须与 cursor 的 `fp` 绑定，且先在每个来源过滤再加入合并。
6. **跨源稳定顺序 + keyset**：
   - 全局顺序：`started_at_key DESC, kind_rank ASC (table=0,view=1,chain=2), id DESC, name ASC`；
   - `started_at_key = replace(substr(ts,1,19),'T',' ')`（view `CreateTime` 已是本地秒文本）；保留 legacy 墙钟观感；
   - 对每个来源使用契约 §2.4 的分区间 keyset（`r > r_c` / `r = r_c` / `r < r_c`），各取 `limit+1`，合并、去重、排序、取前 limit，再判 `has_more`；cursor = 当前页最后一条（含足够 tie 信息，如 view 原始 TaskId/MvName）；
   - 不允许用 per-source 翻页叠加/offset/旧 `items.truncate(limit)` 代替；若某个来源无法 keyset，必须拒绝实现/降级方案，不能静默把该来源截断后声称 `has_more=false`。
7. **view 适配层（建议单独模块 + trait/fake）**：
   - `DorisViewSource` 封装 `tasks('type'='mv')` 查询、8s 超时、status/keyword/keyset/排序；
   - 排序/键：`TaskId` 数值化；若 `TaskId` 非数字/为空/重复，不能只靠解析后 id=0；需原始 `TaskId`+`MvName`+`CreateTime` 的稳定键，并确认输出 `id` 仍按旧规则（无法解析为 0）；**先在真实 Doris 验证**；若做不到，建议新 cursor 模式暂不开放 view/kind=all，并明确报错，而不是回退旧截断；
   - **fail-closed**：新路径需要 view 时，无 Doris 连接/不可达/超时/查询错误 → `503 source_unavailable`（带清晰错误，不返回部分页/cursor）。只查 table/chain 不访问 Doris。旧路径的原 `warn!` 行为不改。
8. **total**：v1 建议恒 `null`；若实现精确 count，仅可返回准确值；不得用已取候选数/已加载数近似。`from/to/kind` 回显。
9. **响应保持旧 item 形状**：table/view/chain 分别沿用旧投影字段；不要为了新路径改前端 `HistoryItem` 形状。

**验收要点**：

- 三类单源与 `kind=all`；空结果；`status` 每个值；keyword 每个来源字段；from/to 边界（00:00:00、23:59:59、跨月/闰年、from=to、非法日期/倒序）；同 started_at 三源并发 tie 跨页不重不漏；view id=0/重复 TaskId 处理；不存在的 Doris → 503；table/chain-only 不受 Doris 影响。
- 至少 1,001 条同一自然日同一类（例如 table）通过多页（limit=50/100）全部可达；不要只验证 ≤1000；验证 `has_more` 与末页。
- View 用可控 fake（明确 mock）验证 adapter；真实 Doris 若不可用必须标为未验证，不写「真实通过」。

---

### P0-4 `GET /api/runs` 新 cursor 模式 + legacy 负 limit 修复

**文件**：`crates/data2x-server/src/api/runs.rs`。

1. 新路径：`pagination=cursor`；limit 1..200 默认 50；cursor；keyword（job.name/run.message/run.id）；status 同 §2.4 映射；sort `started_at|id`、order asc/desc 默认 desc；新默认排序 `ORDER BY r.started_at DESC, r.id DESC`；tie id 同向；`total` 精确 COUNT 或 null；`limit+1` 判 has_more；响应用通用 envelope。
2. Legacy `/api/runs?limit`：保留默认 50 与正数 `min(500)`；**修掉负值无限制**：建议 `q.limit.clamp(1, 500)`（0 是否继续返回 0 需保持兼容？0 是已有行为但无合理调用；建议 0→1 或 400；为了 legacy 兼容可只对 `<0` clamp 到 1，并在契约/发布说明记录；至少不要让 `-1` 全量）。增加测试 `limit=-1` 不返回全量。`GET /api/runs?limit=100` 旧 UI 不变（`id DESC`）。
3. 新路径排序与 legacy 不同需在切换时告知（契约 §2.5）。

**验收**：新路径第一页/末页/筛选/同时间戳;旧正数 limit 不变; 负 limit 回归测试; 0 行为按决定写测试。

---

### P0-5 索引迁移（`SCHEMA_VERSION: 2 → 3`）

**文件**：`crates/data2x-server/src/db.rs`。

当前：`SCHEMA_VERSION = 2`（`db.rs:579`）；`run_migrations` 逐版本块（`687-781`），写 `schema_migration`；`current > SCHEMA_VERSION` 拒绝降级启动（`681-685`）。基线 `SCHEMA` 里现有：`idx_run_job(job_id, started_at DESC)`、`idx_chain_run(chain_id, id DESC)`、`idx_run_active_lease(status, lease_until)`；`job` 只有 `name` 唯一索引；`job_table` 无显式二级索引。

**建议新增（名称/表达式最终以 `EXPLAIN QUERY PLAN` 验证为准）**：

```sql
-- v3: list-pagination-indexes
CREATE INDEX IF NOT EXISTS idx_job_updated_id
  ON job(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_job_created_id
  ON job(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_job_source_updated_id
  ON job(source_conn_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_job_enabled_updated_id
  ON job(enabled, updated_at DESC, id DESC);

-- 最新一次运行（failed/running）与按任务运行历史
CREATE INDEX IF NOT EXISTS idx_run_job_id_id
  ON run(job_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_run_started_id
  ON run(started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_run_status_started_id
  ON run(status, started_at DESC, id DESC);

-- 新 runs/all 的 chain 时间线 / 状态筛选
CREATE INDEX IF NOT EXISTS idx_chain_run_ts_id
  ON chain_run(ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_chain_run_status_ts_id
  ON chain_run(status, ts DESC, id DESC);

-- 取页的 job_table 批量装载 + mode 过滤
CREATE INDEX IF NOT EXISTS idx_job_table_job_id_id
  ON job_table(job_id, id);
CREATE INDEX IF NOT EXISTS idx_job_table_job_mode
  ON job_table(job_id, load_mode);
```

> `chain_run` 查询还带 `COALESCE(marked,1)=1`；确认执行计划是否可用上述索引，必要时改为 `marked=1`（旧数据默认值逻辑需核对）或加 expression/partial index；不要为了索引悄悄改变 `COALESCE(marked,1)=1` 语义。`sort=name/tables` 无常规索引，先测规模；必要时再评估生成列/物化计数（不在 v1 强制）。

**迁移规则**：

- 追加 `if current < 3 { ... CREATE INDEX ...; INSERT INTO schema_migration(version,name,applied_at) VALUES (3,'list-pagination-indexes',?); }`；**不要修改 v1/v2 已发布块**；`SCHEMA_VERSION` 改 3；更新 `db.rs` 现有 migration 测试里对版本的断言（`909/1014` 行用的是常量，一般无需改；新增 v3 升级用例）。
- 加测试：全新库 → 版本 3 + 新索引存在；v2 旧库（可用迁移前 fixture/手工建旧表）启动升级 → 数据保留、版本 3、索引存在；重复启动幂等；索引创建失败回滚/阻塞启动有明确错误（参照 `migration_failure_blocks_startup`，`1063` 行附近）。
- 大数据首启 `CREATE INDEX` 会持写锁，评估维护窗口与启动超时；先备份。
- **回滚限制**：旧二进制遇到 `schema_version=3` 会按 `681-685` 拒绝启动；发布说明必须写明前滚/回滚需同版本兼容二进制，不能只回退 binary。索引本身可 `DROP INDEX`，但 `schema_migration` 版本需人工/兼容迁移处理；不建议生产手工改。

---

### P0-6 权限/隔离（先决策，再决定是否本轮纳入）

**现状**：`Access::Editor` 入口（`policy.rs:150,232-236`），无用户行隔离（契约 §1.4）。本轮未改。

**待办**：

1. **先确认产品目标**：「所有 admin/editor 共享全局任务/运行」是否可接受？若可接受：只需保持 guard 矩阵、SQL 同一基础 WHERE、不增加 `user_id/owner` query 参数；在验收中明确「无用户级隔离」。若不可接受：走下面 2-5，并把它作为独立安全改造，不与分页 SQL 混为一个未验证的大改。
2. **数据模型**（若隔离）：
   - migration 加 `job.owner_user_id INTEGER NULL REFERENCES app_user(id)`（`NULL`=全局/历史，迁移时映射到 admin 或专门 system 用户）；或 `job_acl(job_id,user_id)`；`chain.owner_user_id`；`run` 通过 `job_id` 继承（不复制以免不一致）；`run` 的 `owner` 租约列绝不能占用；
   - view 同步来自 Doris `tasks()`（全局账号），需要 Doris 侧按库/表归属或明确仅 admin/全局可见；仅 SQLite 过滤无法凭空给 view 行归属。
3. **身份注入**：handler 通过 `HeaderMap` + `current_user` 或 guard 注入的 `User`（`auth_on=false` 时返回 None/系统主体）；不要从 query/body 取 `user_id`。
4. **同一 SQL 范围**：page/count/keyset 共用带 `owner` 谓词的 base query；`failed/running` 的 latest run 子查询也应限制在可见 job；`total` 必须同范围；cursor `fp` 建议包含可见主体/角色，防止切换账号复用旧 cursor。
5. **测试**：A/B 两 editor（只看到自己 + 全局）、admin、viewer、AUTH=off；不可通过 keyword/status/cursor/total 推断他者记录；直接改 cursor key 不能越权（cursor 只影响位置，权限仍来自 session）；`runs/all` 的 table/chain/view 各自范围。
6. **保留** 401/403 入口测试（HTTP 层，不是只调 handler）。

---

## 2. 建议实施顺序

1. **P0-1** Rust 公共游标/指纹/校验 + TS/Rust 金向量。
2. **P0-5** 索引与 v3 迁移（或与 P0-2 同 PR，先测执行计划）。
3. **P0-2** `/api/jobs`（仅后端新路径；**不要同 PR 切 Jobs UI**，除非分组方案已定）。
4. **P0-4** `/api/runs`（小、独立、顺手修 legacy 负 limit）。
5. **P0-3** `/api/runs/all`（拆 view adapter 与 fake 测试；真实 Doris 验证单独记录）。
6. **P0-6** 权限：先文档确认；若做则独立 PR/迁移。
7. 后端稳定后另开前端切换轮（Runs 先、Jobs 等分组策略）；切换前保留旧调用点可一键回滚。

---

## 3. 兼容、迁移与回滚

### 3.1 兼容矩阵

| 请求 | 必须返回 | 备注 |
|---|---|---|
| `GET /api/jobs`（无 query） | 旧裸 `JobOut[]`，`id DESC` | 旧 UI `api.jobs.list()` 不变；新参数在无 `pagination=cursor` 时忽略 |
| `GET /api/jobs?pagination=cursor&...` | 新 envelope | 新前端调用；`pagination` 其他值 400 |
| `GET /api/runs/all?from&to&kind&limit`（无 `pagination`） | 旧 `{from,to,kind,items}` | 旧 UI `fetchHist`/`viewStat` 不变；`limit` 仍 1..1000；`kind=all` 仍不含 chain；`since/latest` 仍可用 |
| `GET /api/runs/all?pagination=cursor&...` | 新 envelope + from/to/kind | `kind=all` 含 chain；from/to 必填/严格；`since/latest` 400；view 失败 503 |
| `GET /api/runs?limit=100` | 旧裸 `RunOut[]`，`id DESC`，上限 500 | 旧 UI 不变（除负值漏洞修复） |
| `GET /api/runs?limit=-1` | 不应再全量返回（400 或 clamp，按 P0-4 决定并测试） | 安全修复；不属于正常旧调用兼容承诺 |
| `GET /api/runs?pagination=cursor&...` | 新 envelope | 新路径默认 `started_at DESC, id DESC` |

**不可同时破坏**：旧 `api.runs.all` 的返回结构只有 `{from,to,kind,items}`；新字段只加在新模式（或旧模式可加法添加？本契约选择**旧模式不添加**，避免任何行为争议；前端旧调用继续按旧形状）。旧 `/api/jobs` 必须保持裸数组，不能偷偷包 envelope。

### 3.2 发布步骤（建议）

1. 数据库备份；在预发/副本验证 v3 迁移耗时、索引执行计划。
2. 后端上线（只新增新模式 + 修复负 limit；旧 UI 无感）。用 curl/集成测试验证旧/新双模式。
3. 前端先切 Runs 历史（feature flag），观察 503/总数未知/加载更多/回滚；再决策 Jobs 分组后切换。
4. 保留 legacy ≥2 个发布周期；更新 OpenAPI/`docs` 和 API 调用点；不要删除旧端点/旧参数。

### 3.3 回滚

- 后端新代码回滚到上一版本前必须确认 DB 是否已被 v3 迁移：旧二进制遇到 schema_version 3 会拒绝启动（`db.rs:681-685`）。因此要么准备理解 v3 的兼容回滚构建，要么不要在同一发布窗口把旧二进制作为回滚目标；只回滚前端调用点（legacy 始终可用）风险最低。
- 纯索引迁移可 `DROP INDEX` 回退结构，但 `schema_migration` 版本记录存在；不要手工降级生产库版本，除非有正式 down migration 与回滚演练。
- 前端回滚：恢复旧 `api.jobs.list` / `api.runs.all` / `pullHistoryPage` 调用；旧 legacy 路径保留，回滚无需后端变更。

---

## 4. 测试矩阵（guide §5.4 + §10 阶段 D）

> 本轮**未执行**以下后端/集成项；仅 `listPagination.test.ts` 的 29 个纯函数用例已通过。下表是后续实现必须逐项补的验收；标注「Mock」的结果不能写成真实集成。

### 4.1 必须覆盖（guide §5.4）

| # | 场景 | 数据/操作 | 期望 | 建议层级 |
|---|---|---|---|---|
| 1 | 第一页 | `pagination=cursor&limit=N`，空库/少量/大量 | 最多 N 条；`next_cursor` 可解；`has_more` 正确；`total` 正确或 null | Rust HTTP/SQLite 集成 |
| 2 | 下一页 | 用上一页 `next_cursor` 再请求 | 不重不漏；顺序一致；cursor 不含 limit 但可改 limit 继续 | Rust 集成 |
| 3 | 最后一页 | 数据量恰为 N 的整数倍 / N*k+1 / 0 | 最后页 `has_more=false,next_cursor=null`；不返回多余条；空结果结构正确 | Rust 集成 |
| 4 | 稳定排序 | 多条 `updated_at` 相同、`started_at` 相同、`name` 同 collation、`tables` 同数 | 由 `id` tie-break 确定；跨页不重不漏；再查询顺序一致 | Rust 集成 |
| 5 | 相同时间戳 | 同秒/同文本 started_at 的 table/view/chain 混合（含相同 id 跨 kind） | 全局 `(time,kind,id,name)` 顺序；同 id 不同 kind 都保留；跨页无重 | Rust + fake Doris |
| 6 | 多种筛选组合 | jobs: status/source/mode/keyword 各单测+两两/全组合；runs: from/to/kind/status/keyword | `items`、`total`、`has_more` 同筛选范围一致；筛选变化旧 cursor 400 | Rust 集成（参数化） |
| 7 | 空结果 | 无匹配 keyword/status、空日期范围、无 job 的 source | `{items:[],next_cursor:null,has_more:false,total:0/null}`；不 500、不沿用 cursor | Rust 集成 |
| 8 | 边界日期 | from=to；首日 00:00:00；末日 23:59:59/23:59:59.999；跨月/跨年/闰日 2024-02-29；from/to 缺失/非法/倒序 | 闭区间整天包含正确；UTC 转换不会偏日；新路径非法=400；legacy 保持旧行为 | Rust 集成（固定服务器 TZ=Asia/Shanghai，记录 TZ） |
| 9 | 非法 cursor | `not-base64`、坏 JSON、错版本、缺字段、错 endpoint/sort/order、坏 key、截断/填充变体 | 全部 400 `invalid_cursor`（不是 500、不是回第一页） | Rust HTTP；TS decode 已覆盖部分 |
| 10 | 条件变化 | 有效 cursor + 修改 keyword/status/kind/from/to/sort/order/source/mode 任一 | 后端 400 `cursor_filter_mismatch`；前端 build 自动丢 cursor；首屏重查；limit 变化则允许 | Rust + TS（TS 已覆盖 jobs 部分） |
| 11 | 旧请求晚返回 | 前端：A 慢请求后发 B 快请求，A 晚到；组件卸载 | A 不覆盖 B；`PageRequestGuard` 丢弃；Abort 生效；卸载不写状态 | Vitest/Playwright 前端切换后；后端无状态无需序号 |
| 12 | 超过 1000 条 | 单日同一 kind ≥1001 条（如 table 1,050 条）+ 混合类型；用 limit=50/100 逐页走完 | 所有 id 恰好一次、末页 has_more=false；不出现旧 `capped` 丢失；`total` 若数字=1050 | Rust 集成；需真实 SQLite 大批量种子，不只是 Mock |
| 13 | 服务端错误 | 模拟 SQLite 查询失败/序列化失败；前端 fetch 失败 | 非 2xx 不返回伪 envelope；前端保留旧列表/错误重试、不把失败当空；新路径 view 失败 503 | Rust 故障注入 + 前端 |
| 14 | 权限过滤与用户隔离 | AUTH=on：未登录、viewer、A editor、B editor、admin；AUTH=off；若实现归属：A/B 数据 | 未登录 401；viewer 403；admin/editor 按已定范围；**当前无隔离时应断言并披露当前全局可见**；有隔离后 A 的 page/count/cursor 均不含 B | Rust HTTP/DB；TS 纯函数不能替代 |
| 15 | 旧调用方兼容 | 无 `pagination` 请求逐项核对旧响应；旧 UI 回归；旧 `limit=1000` 日补全；旧 `kind=all` 不含 chain；`since/latest` | 旧响应结构/顺序/default/上限不变；旧 UI 行为测试通过；不因新模式改变 legacy | Rust 快照/集成 + 前端旧回归 |
| 16 | 新路径 view 失败 | 新 `kind=all` / view：Doris 不可达、超时、无连接；旧同请求 | 新：503 且无部分 items/cursor；旧：保持旧行为并标注 | Rust + fake Doris；真实 Doris 不可用标未验证 |
| 17 | 负 limit / 极端参数 | `/api/runs?limit=-1/-10`；`/api/runs/all?limit=0/-1/1001`；新路径 `limit=0/201/abc` | runs 负值不再全量；旧 runs/all 仍 clamp 1..1000；新路径 400 | Rust HTTP |
| 18 | 参数注入/通配 | keyword 含 `% _ ' " -- ;`、`#id`；sort/status 注入串 | 字面量匹配、无 SQL 注入/无 LIKE 通配；非法白名单 400；合法 `%`/`_` 作为普通字符 | Rust 集成 |

### 4.2 阶段 D 大数据/性能（不能只在 20 条 Mock 上验证）

- **种子**：SQLite 临时库/QA 副本至少 **3,000–5,000 jobs**（含父/子任务、不同 updated_at、空/多 tables、各状态）与 **10,000+ runs**（含同秒、跨日、多 job），chain_run 若干；view 用 fake 或真实 Doris 可用数据（明确区分）。
- **测量**：冷/热第一页 P50/P95、下一页 P95、最后一页、`total` 耗时、响应体大小、SQLite 查询次数（确认无 N+1）、`EXPLAIN QUERY PLAN` 是否命中新索引；对比旧全量 `/api/jobs` 载荷与耗时。
- **阈值**：按产品/运维确认（建议先实测后定；不要先写一个「100ms」再放宽）；至少不能随总数据量线性增长到不可接受。结果记录环境、数据集、命令、commit/dirty 状态、样本数。
- **前端页面**：切 UI 后在数千任务/万条 run 上测首屏、快速筛选、连续加载更多、旧响应、内存/长列表；本轮没有切 UI，**页面级 Phase D 未执行**。

---

## 5. 开放问题 / 待确认（实现前先拍板）

1. **Jobs 总任务归组**：维持组 UI → 推荐新增 `/api/jobs/entries`（group 作为 entry，子任务随组）或后端返回父子；接受扁平列表 → 明确产品变更。未定前 Jobs UI 不切换。
2. **`name` 排序**：接受 SQLite NOCASE（中文按二进制/UTF-8 序），还是必须保持拼音（需要额外排序键/扩展）；`tables` tie-break 变化是否可接受。
3. **默认顺序/页大小**：Jobs 从 `id DESC`/8–24 → `updated_at DESC`/50 的选择；Runs 从最近 100 行 → cursor starts_at；是否提供兼容选项。本契约采用 guide 推荐值，但需要 UI 确认。
4. **`kind=all` 新语义**：确认新 cursor 模式包含 chain（本契约推荐/要求）；旧 legacy 不变。若产品希望旧接口也含 chain，则另立 breaking 变更，不能借 cursor 开关偷偷改旧。
5. **`since/latest`**：本契约新 cursor 模式拒绝；是否需要 cursor 版「每 MV 最近一次」/`since`，需单独设计（涉及 view 聚合与 keyset）。旧 view 卡片暂留 legacy。
6. **Doris 能力与 TaskId**：真实 Doris `tasks()` 是否支持 keyset/下推/`CAST`；TaskId 为空/非数值/重复的现实数据比例；若不可支持，新 view 分页应明确暂不可用（503/功能门控），不能降级旧截断。
7. **用户隔离**：是否本轮必须？当前没有可用的归属模型；若要做，先定 admin/editor/viewer 可见规则、历史数据归属、Doris view 归属；否则验收写「无用户级隔离」。
8. **`total` for runs/all**：恒 null 还是单源/全源精确计数？如果精确需要评估 Doris COUNT 成本与一致性（`tasks()` 全量扫描）。
9. **HMAC/加密游标**：v1 仅结构校验 + 指纹；是否需要防伪造签名；游标不加密，是否接受任务名等出现在 key 中。
10. **时区**：保持服务器本地日（本契约）；是否未来迁 UTC 显式 tz；多实例跨时区部署需要统一时区。

---

## 6. 附：实现检查清单（Review 用）

- [ ] 所有 SQL 中用户输入都是 `?` 绑定；`sort/order/status/kind/source/mode` 经 enum 白名单；没有 format! 用户字符串（view 日期先严格校验/必要时绑定）。
- [ ] `pagination=cursor` 才走新逻辑；旧路径分支有回归测试；旧 `kind=all` 不含 chain。
- [ ] `has_more` 由合并后候选数 > limit 判定；`next_cursor` 与 `has_more` 一致；空结果正确。
- [ ] Jobs 同值 tie-break；Runs 同时间跨 kind tie；view 兜底键；跨页不重不漏。
- [ ] Jobs `updated_at` 返回；旧 `JobOut` 其余字段不变；批量表加载后顺序与旧一致。
- [ ] `failed/running` 用最新 run（id 最大）且解释不做组聚合；UI 口径变化写发布说明。
- [ ] runs/all 新路径来源失败 503；旧路径行为保留；`from/to` 本地日半开边界；`to_exclusive` 正确。
- [ ] legacy `/api/runs?limit=-1` 不再全量；正数上限不变。
- [ ] 迁移 v3 索引 + `SCHEMA_VERSION=3` + 升级/幂等/失败测试；回滚限制文档化。
- [ ] 权限入口测试 401/403/AUTH=off；若有归属模型，page/count/cursor 全部同谓词并测 A/B。
- [ ] 大数据集/同秒/超 1000/非法参数/服务端错误/旧请求晚返回均有可复现证据；没有用 Mock 冒充真实 Doris。
- [ ] 最终报告：在真正实现前保持「列表分页未关闭」；本轮仅纯模块 29/29 Vitest 通过（如交付时数字未变）。

