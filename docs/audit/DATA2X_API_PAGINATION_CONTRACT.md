# DATA2X 任务 / 运行记录列表分页 API 契约（提案）

| 项目 | 值 |
|---|---|
| 状态 | **提案 / 待后端实现；本轮没有修改任何后端端点或 UI 调用** |
| 依据 | Desktop `DATA2X_AI_FRONTEND_REMEDIATION_GUIDE.md` §5、§9、§10 阶段 D、§11 |
| 源码基线 | `e4cf1138deaefd2234ccff2753d9c7f8b94c11dd`（`main`）+ 本轮未提交工作区；核查时刻 `2026-12-16 19:05 +08:00` |
| 同期交付 | `web/src/lib/listPagination.ts`、`web/src/lib/__tests__/listPagination.test.ts`、`docs/audit/DATA2X_API_PAGINATION_BACKEND_TODO.md` |
| 结论 | **列表服务端分页仍为开放问题**：当前 `/api/jobs`、`/api/runs/all`、`/api/runs` 都不能在不丢数据的前提下做服务端筛选/游标分页。本文件定义可直接照做的目标契约与兼容边界。 |

> 行号说明：后端 `crates/data2x-server/src/**` 在本轮未被本任务修改，行号可复现；`web/src/views/Jobs.vue` 同期被其他工作流拆分为 `useJobsListModel.ts`，本文件以核查时刻的工作区为准并写清函数名，后续行号可能随并行改动偏移。

---

## 0. 一页结论

1. **`GET /api/jobs`**：`jobs.rs:190-200` 先 `SELECT id FROM job ORDER BY id DESC`，再对每个 id 调用 `load_job`（`jobs.rs:158-188`，每条再查一次 `job` 与一次 `job_table`），整体是 **1 + 2N 次查询**，无任何 query 参数校验、无分页/搜索/排序，返回裸 `Vec<JobOut>`。
2. **`JobOut` 没有 `updated_at`**（`jobs.rs:109-128` 止于 `created_at`），但 DB `job` 有 `updated_at`（`db.rs:44-45`），且 create/update/set_enabled/assign_children 都会写入。新排序用 `updated_at` 此前必须先在响应里补这个字段（加法变更）。
3. **`GET /api/runs/all`** 只有 `from/to/kind/limit/since/latest`（`runs.rs:220-239`）。`limit` 默认 200、`clamp(1,1000)`（`runs.rs:403`）；**`kind=all` 只有 table + view，不含 chain**（`runs.rs:409/440/512`）；table/chain 用 `substr(时间,1,10)` 闭区间，view 用 `CreateTime >= 'from 00:00:00' AND <= 'to 23:59:59'`；view 失败只 `warn!` 后留空（`runs.rs:473-477`），没有 degraded 标记；最终按 `started_at` 文本倒序、稳定排序后 `truncate(limit)`（`runs.rs:557-562`）；没有 cursor/has_more/total/status/keyword。
4. **`GET /api/runs`** 只有 `limit`，默认 50；`q.limit.min(500)` **只封顶、没有 `max(1)`**（`runs.rs:60-65`）。SQLite 对负 `LIMIT` 视为不限制，故 `GET /api/runs?limit=-1` 可绕过 500 上限并全量返回；0 返回空。无日期/状态/关键字/总数。
5. **权限**：全局 `guard` 对所有 `/api/*` 做集中策略校验（`api/auth.rs:173-222`）；三个 GET 都是 `Access::Editor`（`policy.rs:150,232-236`），即 `AUTH=on` 时仅 `admin`/`editor` 放行，`viewer` 与未知角色 403，未登录 401。**没有按用户过滤行**：`job`/`run` 表没有用户/租户归属列，handler 也不提取当前用户；`run.owner` 是执行器租约实例标识（`engine/lease.rs:9-10,30-32`），不是登录用户。因此当前所有 admin/editor 看到同一份全局任务与运行记录，**不存在用户隔离**。
6. **前端现状（未切换）**：Jobs 仍一次 `api.jobs.list()` 取全量，在 `lib/jobsList.ts` / `views/useJobsListModel.ts` 里做客户端筛选、排序、8/12/24 条分页；Runs 仍按 `lib/runs.ts` 的按天回退 + 每类 `HIST_PAGE=100` + 单日 `HIST_DAY_CAP=1000`；Runs 历史的状态/关键字只过滤已加载到浏览器的记录；`/api/runs` 只取最近 100 条用于表格/概览。
7. **目标方案**：新调用方显式加 `pagination=cursor` 才启用新 envelope；无此参数时保留现有数组/旧对象与旧语义（双模式）。新契约使用 `limit` 默认 50、最大 200、稳定复合排序、`next_cursor + has_more + total(number|null)`、白名单筛选与排序、游标绑定筛选指纹；`runs/all` 新模式的 `kind=all` 合并三类且任何请求源失败都 fail-closed 返回 503，不再静默漏数据。
8. **为什么本轮不做后端**：见 §5；需要改 SQL/查询结构、增加索引和迁移、处理 Doris 跨源 keyset 与状态/关键字下推、补 Rust 集成测试；不在本轮独占写入范围内。**不能把本轮交付表述为「分页已实现」**。

---

## 1. 现状核查（代码证据）

### 1.1 `GET /api/jobs`

路由：`jobs.rs:1154-1156`（`.route("/api/jobs", get(list).post(create))`）。

handler 签名（`jobs.rs:190`）只有 `State<AppState>`，没有任何 `Query`/用户提取：

```rust
pub(crate) async fn list(State(st): State<AppState>) -> ApiResult<Json<Vec<JobOut>>> {
    let ids: Vec<i64> = sqlx::query_scalar("SELECT id FROM job ORDER BY id DESC")
        .fetch_all(&st.db).await.api_err()?;
    let mut out = Vec::new();
    for id in ids {
        out.push(load_job(&st.db, id).await?);
    }
    Ok(Json(out))
}
```

`jobs.rs:158-188` 的 `load_job`：`SELECT * FROM job WHERE id = ?`，再 `SELECT * FROM job_table WHERE job_id = ? ORDER BY id`。所以 N 个任务实际是 **1 次取 id + N 次 `job` + N 次 `job_table`**，并包含所有表映射/派生配置；数据量增长时浏览器与 SQLite 都线性变差。

| 核查项 | 实际事实（证据） |
|---|---|
| 分页 | 无 `limit/cursor/page/offset`；全量返回 `Vec<JobOut>` |
| 搜索 / 筛选 | 无 `keyword/q/status/source/mode`；任何 query 都被忽略 |
| 排序 | 固定 `ORDER BY id DESC`（`jobs.rs:191`） |
| 响应形状 | 裸数组 `JobOut[]`（`jobs.rs:190,199`） |
| `JobOut.updated_at` | **不暴露**。字段列表见 `jobs.rs:109-128`，最后为 `created_at` |
| DB `job.updated_at` | 存在：`db.rs:31-46`（`updated_at TEXT NOT NULL`）；create 写入（`jobs.rs:532,550-551`）、update 写入（`jobs.rs:570,573,585-588`）、set_enabled 写入（`jobs.rs:1062-1078`）、assign_children 写入（`jobs.rs:701-705`） |
| get_one | `jobs.rs:202-207` 复用 `load_job`；无筛选或归属校验 |
| create/update | `jobs.rs:524-559` / `561-594`；返回 `load_job` 的 `JobOut`，也不带 `updated_at` |
| 权限 | `GET /api/jobs` = `Access::Editor`（`policy.rs:150`）；`AUTH=on` 时 admin/editor 可读，viewer 403；SQL 无按用户 WHERE |
| 分组 | `job` 表同时含总任务（`parent_id IS NULL` 且有子任务）与子任务；`/api/jobs` 扁平返回全部行，总任务归组由前端 `buildJobsView` 负责（`web/src/lib/jobsList.ts:197-241`） |

**影响**：任务列表规模达到千级时，一次加载所有任务及全部 `tables` 配置；客户端筛选排序无法替代服务端分页；单纯给当前 SQL 加 `LIMIT` 而不改 `ORDER BY`/`created_at` 排序会改变现有默认顺序，且无法处理总任务-子任务分组（详见 §2.3、§4.1、§6）。

### 1.2 `GET /api/runs/all`

路由：`runs.rs:570-573`。`AllQuery` 定义 `runs.rs:220-239`：`from`、`to`、`kind`、`limit`、`since`、`latest`，全部 `Option`。

```rust
let today = chrono::Local::now().format("%Y-%m-%d").to_string();       // runs.rs:396
let week_ago = (chrono::Local::now() - chrono::Duration::days(6))...;  // 397-399
let from = q.from.filter(|s| date_ok(s)).unwrap_or(week_ago);           // 400
let to   = q.to.filter(|s| date_ok(s)).unwrap_or(today);                // 401
let kind = q.kind.unwrap_or_else(|| "all".into());                      // 402
let limit = q.limit.unwrap_or(200).clamp(1, 1000);                      // 403
let since = q.since.filter(|s| date_ok(s));                             // 404
let latest = q.latest.unwrap_or(false);                                 // 405
```

`date_ok`（`runs.rs:241-246`）只检查长度 10、第 5/8 字符为 `-`、其余为数字或 `-`；不验证真实日历日，不校验 `from <= to`。非法格式查询值会被 **静默丢弃并回退默认值**（`2026-99-99` 形状合法会被接受）。

| 数据源 | 实际 SQL / 限制（行号） |
|---|---|
| table（kind=all/table） | `SELECT r.id, r.job_id, COALESCE(j.name,'') AS job_name, ... FROM run r LEFT JOIN job j ON j.id = r.job_id WHERE substr(r.started_at,1,10) >= ? AND substr(r.started_at,1,10) <= ? ORDER BY r.id DESC LIMIT ?`（`runs.rs:410-416`）；`LIMIT = limit`。只查 `run`，不展开 `run_table` |
| view（kind=all/view） | 取第一个 `conn WHERE kind='doris' ORDER BY id LIMIT 1`（`runs.rs:442-446`）；`MvName,... FROM tasks('type'='mv') WHERE CreateTime >= '{lo} 00:00:00' AND CreateTime <= '{to} 23:59:59'`（`runs.rs:451-455`），`lo = since.unwrap_or(from)`；普通模式 `ORDER BY CreateTime DESC LIMIT {limit}`（463）；`latest=true` 时 `QUALIFY ROW_NUMBER() OVER (PARTITION BY MvName ORDER BY CreateTime DESC)=1` 后排序，**不再加 LIMIT**（456-464）。Doris 查询超时 8s（467-472）；没有 Doris 连接/配置或查询失败时只写 `warn!` 日志并继续，最终只是少这一来源（473-477），没有状态字段 |
| chain（**仅 kind=chain**） | `SELECT ... FROM chain_run c LEFT JOIN chain k ... LEFT JOIN job j ON j.id = c.run_id WHERE substr(c.ts,1,10) >= ? AND substr(c.ts,1,10) <= ? AND COALESCE(c.marked,1)=1 ORDER BY c.id DESC LIMIT ?`（`runs.rs:513-525`） |

关键行为（均已从源码确认）：

- **`kind=all` 不含 chain**：table 块条件 `kind == "all" || kind == "table"`（`runs.rs:409`），view 块 `kind == "all" || kind == "view"`（`runs.rs:440`），chain 块只有 `if kind == "chain"`（`runs.rs:512`）。所以 `kind=all` 实际是 table+view。现有前端 `histSourceKinds('all')` 因此拆成三类并发查询再合并（`web/src/lib/runs.ts:16-17,28-31`）。
- **未知 `kind`**（如 `kind=foo`）没有白名单校验；三个条件都不命中，返回 `items: []`、HTTP 200，而不是 400。
- **最终合并/排序/截断**：`items.sort_by` 把 `started_at` 的 `T` 换成空格后按字符串降序（`runs.rs:557-561`）；Rust 切片 `sort_by` 稳定，等值时保持插入顺序（table→view→chain）；随后 `items.truncate(limit)`（562）。合计最多返回 `limit` 条；每个来源各自最多先取 `limit` 条。
- **1000 上限 / 静默截断风险**：`limit` 最大 1000。旧 UI 用 `HIST_DAY_CAP = 1000` 补单日整天（`web/src/lib/runs.ts:34-36,356-357`）；当某天某类（如 table）记录数 `>= 1000` 时，只返回该天 `ORDER BY id DESC LIMIT 1000` 的一批，最旧的那部分不可达，且 `whole.length >= 1000` 只能保守标记 `capped`（恰好 1000 条也会被标记为可能截断，`runs.ts:337-338`）。`kind=all` 的每来源各自 `LIMIT limit` 后合并截断，虽不会让 newer 记录被旧来源挤掉，但不能突破 `limit ≤ 1000` 的请求上限；超过 1000 条的单日单类记录仍翻不到。
- **时间语义**：table/chain 时间来自 `db::now()`（`db.rs:843-846`），是**服务器本地时区、秒精度的 RFC3339**（例如 `2026-11-27T08:34:07+08:00`；不是 UTC，也没有 `.mmm`）。table/chain 用字符串前 10 位（本地日期）闭区间筛选；view 的 Doris `CreateTime` 是无时区 `YYYY-MM-DD HH:MM:SS`，用闭区间 `['from 00:00:00','to 23:59:59']`。默认范围是服务器本地今天往前 6 天（共 7 个自然日）。
- **`since` / `latest`**：只作用于 view。`since` 覆盖 view 下界 `lo`，不改变 table/chain 下界；`latest` 对 view 每个 `MvName` 只留最近一次。两者放在 `kind=all` 时不会改变 table/chain/chain 逻辑。
- **响应**：`{ "from": from, "to": to, "kind": kind, "items": items }`（`runs.rs:565-567`），**没有 `next_cursor`、`has_more`、`total`**。

**影响**：无法区分「到末页」与「到达 1000 上限」；状态/关键字筛选只能作用于已加载子集；`kind=all` 语义与 UI「全部」不一致；视图数据源不可用会静默变成空/部分。

### 1.3 `GET /api/runs` 与 `/api/runs/{id}` 等

路由：`runs.rs:570-579`。

| 项 | 实际情况 |
|---|---|
| `ListQuery` | `runs.rs:24-28`：只有 `limit: i64`，`#[serde(default = "default_limit")]`，默认 50（30-32） |
| `list_runs` SQL | `runs.rs:34-41`：`SELECT r.*, j.name AS job_name FROM run r LEFT JOIN job j ON j.id = r.job_id ORDER BY r.id DESC LIMIT ?` |
| `RunOut` | `runs.rs:9-22`：`id, job_id, job_name, trigger, status, total_tables, ok_tables, failed_tables, started_at, finished_at, message`；**无日期筛选字段/总数/updated_at** |
| handler | `runs.rs:60-65`：`list_runs(&st.db, q.limit.min(500))`；**默认 50，正数封顶 500；0 原样传 0；负数无下界**。SQLite 中 `LIMIT -1`/任意负值表示不限制，故负数会全量返回（代码风险，不是已测试的 UI 路径） |
| 排序 | `id DESC`，不是 `started_at` |
| detail | `runs.rs:67-119` 返回 `{run, tables, events}`；`.route("/api/runs/{id}", get(detail))`（575）；无分页问题 |
| 权限 | `GET /api/runs`、`/api/runs/{id}` 都是 `Access::Editor`（`policy.rs:232,236`）；retry/stop 等写操作是 Admin（235,237-238） |
| UI 使用 | `Runs.vue:349` 调 `api.runs.list(100)` 作为最近运行表；`Jobs.vue:71` 调 `api.runs.list(80)` 拼每个任务的最近状态；数据仅最近 N 条，无法翻到更早；`Runs.vue` 概览也说明按最近 100 条统计（`Runs.vue:664` 一带） |

### 1.4 权限过滤与用户隔离（AUTH 模式）

1. **入口权限（有）**：`api/auth.rs:173-222` 的 `guard` 在 `auth_on=true` 时按 `MatchedPath` 查 `policy::ROUTES`；三个列表 GET 为 `Access::Editor`，`policy::allows`（`policy.rs:289-296`）只允许 `admin`/`editor`；`viewer` 及未知角色 403，无会话 401。`AUTH=off` 时 guard 直接放行（`auth.rs:174-177`），保持本地/内网无认证模式。
2. **行级隔离（无）**：`job` 表无 `owner_user_id`/`tenant_id`/`created_by`（`db.rs:31-46`），`chain` 无归属人（`db.rs:111-130`），`run` 的 `owner` 列是租约持有者（`db.rs:747-763` → `engine/lease.rs:9-10,30-32` 的实例 ID `hostname:pid`，由 `runner.rs:507-519` 写入），**不是用户 ID**。`jobs.rs:190-200` 与 `runs.rs:391-568` 都不提取 `User`，SQL 也没有 `WHERE owner = ?`。因此 `AUTH=on` 时任一 admin/editor 都能看到并分页同一全局数据集；viewer 在入口被挡。`perm` 表（`db.rs:445-450`）是数据查询接口的表级权限，不作用于 `/api/jobs` 或 `/api/runs/all`。
3. **目标契约必须保持入口矩阵；「权限隔离到 SQL 层」的前提是数据模型先有归属**：当前 v1 最多只能声明「仅 admin/editor 可进入，查询本身是全局范围」。若要求用户间隔离，必须先给 `job`/`chain`（以及 view 来源）定义归属，并在**同一份基础 WHERE** 中同时约束分页行、`COUNT(*)`、筛选和 cursor 校验，不能只在返回后过滤。详见 §2.7 与 TODO P0-6；本轮不虚构已隔离。
4. **禁止**把 `owner`/`user_id`/`tenant` 当作 query 参数让调用方指定可见范围；身份只能来自会话（`HeaderMap`/guard 注入）。`AUTH=off` 时按当前本地可信模式保持全局。

### 1.5 前端当前实现（只读核查）

| 文件/函数 | 现状 | 影响 |
|---|---|---|
| `web/src/api.ts:622-664` | `api.jobs.list: () => req<Job[]>('/api/jobs')`，没有参数 | 只能全量取 |
| `web/src/api.ts:700-714` | `api.runs.list(limit=50)` → `/api/runs?limit=...`；`api.runs.all(from,to,kind,limit,opts)` → URLSearchParams `{from,to,kind,limit}`，可选 `since/latest`；返回类型 `{from,to,kind,items}` | 没有 cursor/envelope 类型 |
| `web/src/views/Jobs.vue:60-86`（当前工作区） | `jobs.value = await api.jobs.list()`；并发 `api.chains.list()`、`api.runs.list(80)`、`api.jobs.graph()`、`api.conns.list()`；`runs(80)` 仅用于每个 job 的第一条状态 `lastState` | 列表首屏拿全量；`failed/running` 状态只覆盖最近 80 条运行 |
| `web/src/views/useJobsListModel.ts:55-75,99-180` | 在已加载全量上 `buildJobsView`（客户端筛选/排序/分组）、`pageCountOf/clampPage`、`pageList`；`PAGE_SIZES=[8,12,24]`（`jobsList.ts:38-39`）；URL query 用 `q/status/source/mode/sort/page/size`；搜索 240ms 防抖只重算客户端列表 | 无服务端分页；刷新/分享能保留 URL 状态但全量数据仍会重取 |
| `web/src/lib/jobsList.ts:101-130` | `jobSearchText` 搜名称、`#id`/纯 id、`target_db`、`source_table/target_table/source_schema`；`nonQOk` 的 `failed/running` 看 `lastState`；`jobMode` 看任一 `load_mode='slice'` | 这是目标 API 筛选语义的参照；`lastState` 不是全量权威值 |
| `web/src/lib/jobsList.ts:13-17,40-53` | `JobsFilters` 的 `status` 为 `all/enabled/disabled/failed/running`、`mode` 为 `all/full/slice`、`sort` 为客户端 `default/name/tables` | 目标 API 值需建立映射：`sort=default`→`updated_at`？见 §2.3/§4.1；`name` 的拼音排序不能直接复用 |
| `web/src/views/Runs.vue:25-48,84-87,168,196-213` | 今日视图统计调 `api.runs.all(today,today,'view',1000)`；`fetchHist` 调 `api.runs.all(from,to,kind,limit)`；首次 `pullHistoryPage(initialStreams...)`，加载更多 `pullHistoryPage(...)` | 依赖旧 `{from,to,kind,items}` 与按天回退 |
| `web/src/lib/runs.ts:29-36,211-237,255-267,319-382` | `histSourceKinds('all')=['table','view','chain']`；`HIST_PAGE=100`、`HIST_DAY_CAP=1000`；`historyKey=kind|id|started_at|name`；`filterHistory` 只在已加载记录上做状态/关键字；`pullHistoryPage` 满页补最旧整日、按天回退、`capped` 标记 | 状态/关键字不是全量筛选；单日单类 >1000 不可达；`kind=all` 由前端三次查询拼合 |
| `web/src/views/Runs.vue:748-756,826-869` | 明示「已加载 N 条/筛选仅针对已加载记录/范围未取尽」；`histCaps` 警告单日单类超过 1000；无「第 x/共 y 页」，因为接口无总数 | 当前 UI 没有虚报「全部」；切到后端 cursor 后要保留这种诚实状态与 `total=null` 处理 |

### 1.6 上轮整改报告 §9 复核

`docs/audit/DATA2X_FRONTEND_FINAL_REMEDIATION_REPORT.md:251-258` 的三条核心 API 缺口**仍然准确**，但有需要补正/细化的地方：

| 报告说法 | 复核结果 |
|---|---|
| `/api/jobs` 返回全量数组、无服务端搜索/过滤/排序/分页（253） | **准确**。补充：`order` 实际固定 `id DESC`；`JobOut` 未暴露 `updated_at`；当前是 1+2N 查询；报告建议的 `{items,total,page,page_size}` 不是本契约推荐（§5.2 建议 cursor，本契约采用 cursor） |
| `/api/runs/all` 只有 `from/to/kind/limit`、limit 1–1000、天粒度、无 offset/cursor/total/status/q；`kind=all` 不含 chain（254） | **准确**。补充：还有 `since/latest`（只作用 view）；`limit` 默认 200 而不是 50；`date_ok` 不验证真实日期、非法值静默回退；`kind` 未校验；view 失败静默留空；最终按 `started_at` 文本稳定排序后截断；`latest=true` 时 view 查询无 LIMIT |
| `/api/runs?limit` 只有 limit（≤500），运行卡只显示最近 100（255） | **准确但上限描述不完整**：`q.limit.min(500)` 没有下界，负数是无限制全量风险；默认 50；0 返回空。新契约建议一并修掉（TODO P0-5），旧正数语义保持 |
| 视图数据源不可达无法区分（256） | **准确**。legacy `kind=view` 可能 200 空；新 cursor 模式改为 fail-closed 503（§2.4），legacy 保持原状以免破坏旧调用 |
| `/api/runs/all/{kind}/{id}`、`/api/runs/{id}` 详情已支持 table/view/chain（258） | **准确**（`runs.rs:257-389,570-579`），不在本次分页契约目标内，不改详情形状；`one_item` 对 view 仍直接查 Doris、无 cursor 问题 |

---

## 2. 目标契约（v1，向后兼容）

### 2.1 双模式与迁移策略

为避免 `/api/runs/all` 已有的 `limit` 参数含义被改变（旧调用方用 `limit=1000` 做单日补全），**三个端点统一用显式开关**：

```text
pagination=cursor
```

- **没有 `pagination` 参数** → **legacy 模式**，输出/行为必须与当前版本一致：
  - `GET /api/jobs` → 裸 `JobOut[]`（仍 `ORDER BY id DESC`，全量）；
  - `GET /api/runs/all` → `{from,to,kind,items}`，`limit` 默认 200、`clamp(1,1000)`，`kind=all` 仍只含 table+view，`from/to` 缺省/非法仍按旧规则；
  - `GET /api/runs` → 裸 `RunOut[]`，`limit` 默认 50、正数 `min(500)`。
  - legacy 模式下，新参数（`cursor/keyword/status/sort/order` 等）**忽略**（与今天未知 query 被忽略一致）；不要偷偷改变旧响应。
- **`pagination=cursor`** → 新模式，返回 envelope 与本文档 §2.2-2.5 的语义。`pagination` 取其他值 → `400 invalid_pagination_mode`。
- 推荐 URL（比 guide 示例多一个显式 `pagination=cursor`；这是为了在 `/api/runs/all` 上不与旧 `limit=1000` 语义冲突，兼容性优先）：

```http
GET /api/jobs?pagination=cursor&limit=50&keyword=...&status=failed&source_id=7&mode=slice&sort=updated_at&order=desc&cursor=...
GET /api/runs/all?pagination=cursor&limit=50&from=2026-12-10&to=2026-12-16&kind=all&status=fail&keyword=...&cursor=...
GET /api/runs?pagination=cursor&limit=50&status=running&keyword=...&sort=started_at&order=desc&cursor=...
```

- **迁移周期**：legacy 模式至少保留 **2 个后续发布周期**；只有仓库内全部调用方迁移并确认后，才评估废弃；废弃旧模式必须另立 major/迁移说明，不在本契约内自动废弃。前端切换/回滚只改调用点，后端 legacy 始终可用（见 §4）。
- 新模式下未知/未支持的 query 参数一律 **400 `unknown_parameter`**（拼错 `cursor`/`limit` 不应静默返回第一页）；legacy 模式保持忽略未知参数。可由后端 select 白名单校验。

### 2.2 通用 envelope、分页不变量与错误

新模式的 2xx 响应（`/api/jobs`、`/api/runs`）：

```json
{
  "items": [],
  "next_cursor": null,
  "has_more": false,
  "total": null
}
```

`/api/runs/all` 新模式的 envelope 额外回显（与当前旧响应同名字段）：

```json
{
  "items": [],
  "next_cursor": null,
  "has_more": false,
  "total": null,
  "from": "2026-12-10",
  "to": "2026-12-16",
  "kind": "all"
}
```

不变量（后端必须保证，前端/测试可据此断言）：

1. `items` 恒为数组；`has_more` 为布尔；`next_cursor` 为 `null` 或非空 opaque 字符串；`total` 为 `null` 或非负整数。
2. `has_more === true` ⇔ `next_cursor` 非空；`has_more === false` → `next_cursor === null`。**不能**像旧响应那样用空 items 猜测是否有更多。
3. 一页最多 `limit` 条；相邻页无重复（按稳定唯一键）；不漏（同一查询快照下；见 §2.8 对并发写入的说明）。`has_more` 的判定必须在最终合并排序后、不是各来源各自判断。
4. `next_cursor` 表示「从上一页最后一条之后继续」，客户端原样回传，不解析、不修改、不拼接其他 cursor。
5. `total`：`null` 合法，**不能**用 `items.length` 充当总数。`/api/jobs`、`/api/runs` 建议返回精确总数（同一筛选范围的 `COUNT(*)`）；`/api/runs/all` v1 建议恒为 `null`，允许未来实现为精确数字；UI 都必须能显示「总数未知」。`total` 是当前筛选的总数，不是本页条数，也不因 cursor 改变。
6. `limit`：默认 **50**，范围 **1..200**。`limit=0`、负数、非整数、`>200` 在服务端 strict 模式 → `400 invalid_limit`；前端 `normalizeListQuery` 对 >200 夹取、非法回退默认。**新 cursor 模式不受旧 1000 上限约束**：一页最多 200，通过 `next_cursor` 持续翻页，不再有「单日单类 >1000 就丢」；不得把旧 `HIST_DAY_CAP` 逻辑带入新路径。
7. `sort`/`order`/`status`/`kind`/`source_id`/`mode` 只从白名单映射到固定 SQL 片段；用户值永不拼接进 SQL。白名单见各端点。
8. 排序值相同的记录必须有第二/第三唯一键；cursor 必须包含该 tie-break。**不能**只用 `ORDER BY started_at` 或 `ORDER BY updated_at`。
9. 日期参数只用 `YYYY-MM-DD` 字符串，原样回显，不做时区换算；边界语义见 §2.6。

错误统一用现有 `ApiError` 的 JSON 体 `{"error":"<中文消息>"}`（`crates/data2x-server/src/error.rs:34-45`；前端 `web/src/api.ts:227-233` 已读 `error`）。可**加法**增加 `code`/`field` 字段（旧客户端忽略未知键）。HTTP 状态：

| HTTP | 触发（新 cursor 模式） | 建议 `code`（可作日志/测试名） |
|---|---|---|
| 400 | `pagination` 非 `cursor`；未知参数 | `invalid_pagination_mode` / `unknown_parameter` |
| 400 | limit 非整数/越界（<1 或 >200） | `invalid_limit` |
| 400 | cursor 非法 base64url/JSON/版本/缺字段/被篡改；或与当前 endpoint/sort/order/filter 不匹配 | `invalid_cursor` / `cursor_filter_mismatch` |
| 400 | status/sort/order/source_id/mode/kind 不在白名单 | `invalid_status` / `invalid_sort` / `invalid_order` / `invalid_source_id` / `invalid_mode` / `invalid_kind` |
| 400 | keyword 超过 200 个 Unicode 标量（或非字符串无法出现于 query） | `invalid_keyword` |
| 400 | runs-all 缺 from/to、非真实日历日、from > to；或使用 cursor 不支持的 `since/latest` | `missing_from` / `invalid_from` / `missing_to` / `invalid_to` / `invalid_date_range` / `unsupported_filter` |
| 401 | `AUTH=on`，无有效会话 | 现有 guard 文案 |
| 403 | `AUTH=on`，viewer/未知角色，或策略未登记 | 现有 guard 文案 |
| 500 | SQLite 查询/序列化/内部错误 | 现有 `ApiError::internal` |
| 503 | **新 cursor 模式的 `/api/runs/all` 需要 view（kind=all/view），但 Doris 连接不存在/Doris 不可达/查询超时**；fail-closed，不返回部分页 | `source_unavailable`（可带 `Retry-After`） |

注意：auth guard 先于 handler/query 解析；401/403 优先于 400。旧模式错误行为保持（例如旧 `runs/all` 的非法日期仍静默回退）。

### 2.3 `GET /api/jobs`（新 cursor 模式）

**请求参数**

| 参数 | 值 / 默认 | 语义（DB 对应） |
|---|---|---|
| `pagination` | 必填 `cursor` | 新模式开关；缺省走 legacy |
| `limit` | 1..200，默认 50 | 页大小 |
| `cursor` | 可选 opaque | 上一页返回的 `next_cursor`；必须匹配本页 filters/sort/order |
| `keyword` | 可选，trim 后 1..200 Unicode 标量 | 字面子串，ASCII 大小写不敏感（SQLite `lower` 限制，非 ASCII 不做 Unicode casefold）；匹配字段：`job.name`、`job.id`（含 `#id` 形式）、`job.target_db`、该任务任意 `job_table.source_schema/source_table/target_table`。`%`、`_` 是普通字符（用 `instr`，不用 LIKE） |
| `status` | `all`（默认）/ `enabled` / `disabled` / `failed` / `running` | `enabled`=`job.enabled=1`；`disabled`=`job.enabled=0`；`failed`/`running`=该 job 的**最近一次运行**（`MAX(run.id)`）状态为 `FAILED`/`RUNNING`。按 job 自身的最近运行判断，**不做总任务聚合**；没有 run 的 job 不命中这两项。与现有 UI 状态值一致，但旧 UI 的 `lastState` 只来自 `/api/runs?limit=80`，切换后语义变为权威最近一次（需在发布说明告知） |
| `source_id` | 可选，正整数 | `job.source_conn_id = ?`（现有 UI URL 的 `source` 映射到此） |
| `mode` | `all`（默认）/ `full` / `slice` | `slice`：存在 `job_table.load_mode='slice'`；`full`：不存在。与 `jobMode` 一致：**没有 table 的总任务容器归 `full`** |
| `sort` | `updated_at`（默认）/ `created_at` / `name` / `tables` / `id` | 白名单；`tables`=该 job 的 `job_table` 行数；`name` 按 SQLite `COLLATE NOCASE`（仅 ASCII 不区分大小写；**不是**前端 `localeCompare('zh-Hans-CN')` 的拼音序，切换需产品确认，见 §6） |
| `order` | `asc` / `desc`（默认 `desc`） | 对主排序字段与 `id` tie-break 同向 |

未传/`all` 的 status、source_id、mode 不进入 WHERE；`keyword` 空串等同未传。`page`/`size`/`q` 等旧 UI 参数**不是**新 API 参数；新 API 不接受 `page`/`offset`。

**排序**（稳定、白名单）：

```text
默认：ORDER BY j.updated_at DESC, j.id DESC
一般：ORDER BY <sortExpr> <order>, j.id <order>
sort=id：ORDER BY j.id <order>
```

`sortExpr` 映射：`updated_at→j.updated_at`、`created_at→j.created_at`、`name→j.name COLLATE NOCASE`、`tables→(SELECT COUNT(*) FROM job_table t WHERE t.job_id=j.id)`、`id→j.id`。`j.id` 为第二键（同向），同时间戳/同名/同表数时仍唯一。

**响应**：

```json
{
  "items": [ { "id": 1, "name": "...", "...": "原 JobOut 全部字段", "created_at": "...", "updated_at": "..." } ],
  "next_cursor": "...",
  "has_more": true,
  "total": 42
}
```

- `items` 保持现有 `JobOut` 全部字段（`jobs.rs:109-128`），**加法**暴露 `updated_at: string`（与 DB 一致；旧客户端忽略即可）。`tables` 顺序仍按 `job_table.id`。
- `total`：建议精确值（同一过滤范围的 `COUNT(*)`，不需要 cursor/排序；可并行）；若实现选择不计数可返回 `null`，但不得返回近似值。
- 空结果：`{"items":[],"next_cursor":null,"has_more":false,"total":0}`（若 total 计算）。
- **分组前置条件**：新 API 的 `items` 是扁平 job 行。当前 `Jobs.vue` 的 `buildJobsView` 依赖全量做「总任务在前+子任务归组、子任务筛选后隐藏空组、按组排序」；直接换用会：
  1. 可能把父任务和子任务分到不同页/漏掉父任务；
  2. 破坏「总任务名命中则保留其全部子任务」的搜索规则；
  3. 使 `matchedTasks/totalTasks` 与当前组内任务计数不同。
  因此 **Jobs UI 切换前必须确定分组策略**（§6 开放项），不能只把 `api.jobs.list()` 换成新 envelope。本契约只定义 job 行的分页，不声称当前分组 UI 可直接兼容。

**SQL 草稿**（`[:...]` 为绑定参数；动态排序/方向只从白名单选固定表达式，绝不拼接用户字符串）：

> 下面把互斥的 `status` / `mode` 分支全部列在同一个示意块里，**实现时只选命中的一条拼入**（不能把 enabled 与 disabled 同时 AND，也不能把 slice 与 full 同时 AND）；`keyword`/keyset 片段按是否提供追加。真正的 SQL 必须先过参数白名单/日期校验。

```sql
SELECT j.id, j.name, j.source_conn_id, j.target_conn_id, j.target_db, j.cron,
       j.enabled, j.parallelism, j.verify_rows, j.truncate_before, j.notify,
       j.sla_minutes, j.alert_after_fails, j.parent_id, j.created_at, j.updated_at
FROM job j
LEFT JOIN run lr ON lr.id = (
    SELECT MAX(r.id) FROM run r WHERE r.job_id = j.id
)
WHERE 1=1
  /* status → 固定分支；例如： */
  /* enabled  */ AND j.enabled = 1
  /* disabled */ AND j.enabled = 0
  /* failed   */ AND lr.status = 'FAILED'
  /* running  */ AND lr.status = 'RUNNING'
  /* source_id */ AND j.source_conn_id = :source_id
  /* mode=slice */ AND EXISTS (
      SELECT 1 FROM job_table mt WHERE mt.job_id = j.id AND mt.load_mode = 'slice'
  )
  /* mode=full  */ AND NOT EXISTS (
      SELECT 1 FROM job_table mt WHERE mt.job_id = j.id AND mt.load_mode = 'slice'
  )
  /* keyword */ AND (
      instr(lower(j.name), lower(:kw)) > 0
      OR instr(CAST(j.id AS TEXT), :kw) > 0
      OR instr('#' || CAST(j.id AS TEXT), lower(:kw)) > 0
      OR instr(lower(j.target_db), lower(:kw)) > 0
      OR EXISTS (
          SELECT 1 FROM job_table kt
          WHERE kt.job_id = j.id
            AND (instr(lower(kt.source_schema), lower(:kw)) > 0
              OR instr(lower(kt.source_table), lower(:kw)) > 0
              OR instr(lower(kt.target_table), lower(:kw)) > 0)
      )
  )
  /* keyset：降序、非 id 排序的示例（升序将 < 改 >；id 同向） */
  AND (
      <sortExpr> < :last_sort_value
      OR (<sortExpr> = :last_sort_value AND j.id < :last_id)
  )
ORDER BY <sortExpr> DESC, j.id DESC
LIMIT :limit_plus_1;
```

- 首页不带 keyset 片段；取 `limit+1` 条，若返回 `> limit` 则 `has_more=true`，`items` 去掉最后一条；`next_cursor = encode(last returned item)`。末页 `has_more=false`、`next_cursor=null`。
- `name` 排序时 keyset 两边使用 `COLLATE NOCASE`（或先在 Rust 用同一规范化逻辑校验；SQL 端必须以相同 collation 比较）。
- `total` 用同一 `FROM/WHERE`（去掉 keyset、order、limit）`SELECT COUNT(*)`；不要数 `tables` 造成重复。
- 取到当前页 job ids 后，用**一次** `SELECT ... FROM job_table WHERE job_id IN (?,...) ORDER BY job_id, id` 批量装 `tables`，替代 N+1（保留原有 `JobOut.tables` 语义；空列表为空数组）。
- 关键字 `lower()` 只对 ASCII 做大小写折叠是 SQLite 内建行为；如产品要求完整 Unicode case-insensitive，需要额外规范化列/FTS（见 TODO 开放项），不能悄悄改用 `LIKE` 拼接。

**Cursor token（jobs）**：`key = [sortValue, id]`（例如 `["2026-12-16T18:40:00+08:00", 279]`）；`sortValue` 类型：时间/name 为字符串、tables/id 为数字。`fp` 见 §2.6。

### 2.4 `GET /api/runs/all`（新 cursor 模式）

**请求参数**

| 参数 | 值 / 默认 | 语义 |
|---|---|---|
| `pagination` | 必填 `cursor` | 新模式 |
| `limit` | 1..200，默认 50 | 每页条数；新路径不再有 1000 上限 |
| `cursor` | 可选 opaque | 上一页 `next_cursor`；绑定全部下面参数与固定排序 |
| `from` / `to` | **必填**，`YYYY-MM-DD` 真实日历日，`from <= to` | 服务器本地自然日闭区间（含首尾整天，见 §2.6）；响应原样回显。**不提供动态默认值**：避免跨午夜/默认值变化导致 cursor 失效；旧模式仍可省略（旧默认最近 7 天） |
| `kind` | `all`（默认）/ `table` / `view` / `chain` | **新模式的 `all` = table + view + chain**（与 legacy `all`=table+view 不同；旧模式不变）。未知值 400 |
| `status` | `all`（默认）/ `ok` / `fail` / `running` / `stopped` | 映射见下表；与 `web/src/lib/runs.ts` 的 `HistStatusFilter` 和 `filterHistory` 口径一致（`runs.ts:24,242-249`） |
| `keyword` | 可选，trim 后 1..200 Unicode 标量 | 字面子串（`instr(lower(...), lower(?))`），`%`/`_` 无通配；按来源匹配字段见下 |
| `sort` / `order` | 固定 `started_at` / `desc`；不传即可 | 新 cursor 模式只支持这一种全局顺序。显式传 `sort=started_at&order=desc` 可接受；其他值 400 `invalid_sort`/`invalid_order` |
| `since` / `latest` | **cursor 模式不支持** | 传任一 → `400 unsupported_filter`。旧模式保持原样（view 卡片继续用旧调用）；未来如需 cursor+latest 另开契约，不在此强行混合 |

`status` 语义（实际状态值来自 `runner.rs:1976-1982`、`chain.rs:138-159` 与 view 的 `runs.ts:127-152` 状态映射）：

| `status` | 匹配实际状态 | 说明 |
|---|---|---|
| `ok` | `SUCCESS` 或 `SUCCEEDED` | 表/队列用 `SUCCEEDED`；Doris view 用 `SUCCESS` |
| `fail` | `FAILED` | 仅此值 |
| `running` | `RUNNING` 或 `PENDING` | 与现有 `statusMatches` 一致；`PENDING` 表/队列通常不出现但兼容 |
| `stopped` | `STOPPED` | 仅此值 |
| `all` / 缺省 | 不过滤 | `SKIPPED`、`PARTIAL` 等只在 all 中出现；UI 不把它们归入 ok/fail/stopped |

`keyword` 匹配字段（对照现有 `filterHistory` 的 `[name, job_name, message, window, id]`）：

- **table**：`job.name`（空 job 仍显示空串）、`run.message`、`run.id` 十进制字符串；
- **view**：`MvName`、`ErrorMsg`（即输出 `message`）、`TaskId` 字符串；
- **chain**：`chain.name`、目标任务 `job.name`（即 `job_name`）、`chain_run.message`、窗口文本 `${since_ts} → ${until_ts}`（与输出 `window` 一致；无完整窗口时为空）、`chain_run.id` 十进制字符串。

**全局顺序 / 去重**（必须唯一、确定）：

```text
started_at_key DESC,
kind_rank ASC,            -- table=0, view=1, chain=2
id DESC,
name ASC                  -- 仅同 kind 同 id 时再打破平局（view 的 TaskId 解析失败/重复）
```

- `started_at_key`：对 table/chain 的 `started_at`/`ts` 做 `replace(substr(ts,1,19),'T',' ')`，对 view 用 `CreateTime`（已是 `YYYY-MM-DD HH:MM:SS`）；即**本地墙钟秒精度**比较，保留 legacy `started_at` 文本排序的观感，不做 UTC 换算。
- 稳定 tie-break：`kind_rank` 明确固定（legacy 等值时的插入顺序正是 table→view→chain，`runs.rs:557-561`）；同 kind 用 `id DESC`；view `id` 是解析后的 `TaskId`，若缺失/非数字解析成 0，则**不能只用 id=0 定位**：用原始 `TaskId`/`MvName` 补齐稳定键（输出 `id` 保持旧规则 0；cursor 可不透明携带原始值）。这一 view 细节必须在真实 Doris 上验证（开放项）。
- **去重**：不同 `kind` 永不互相去重（table#7 与 chain#7 是两种记录；legacy UI 也同时展示）；同 kind 用上述完整键去重。table/chain 的 PK `id` 已唯一；`view` 需后端用原始 `TaskId`+`MvName`+`CreateTime` 保证同一行可重复识别。前端 `mergePage` 默认使用 `kind:id`，view id=0 退化到 `kind:0:started_at:name`（与 `historyKey` 同口径），可通过 `keyOf` 覆盖。
- **cursor keyset**（跨三源实现的关键）：
  - 令 cursor 为 `(T, r_c, id_c, name_c)`（`T`=上一页最后一条的 `started_at_key`），对候选来源的固定 rank `r`：
    - `r > r_c`：包含 `started_at_key <= T`（同一时刻更大 rank 的行排在 cursor 之后）；
    - `r = r_c`：包含 `started_at_key < T` 或（`= T` 且（`id < id_c` 或（`id = id_c` 且 `name > name_c`）））；
    - `r < r_c`：只包含 `started_at_key < T`（同刻更小 rank 已排在 cursor 之前）。
  - 对每个被选中的来源各取最多 `limit+1` 条，合并、按全局顺序排序、去重，取前 `limit` 条；只要合并候选总数 `> limit` 即 `has_more=true`，`next_cursor` 取当前页最后一条；否则 `has_more=false`。
  - **不允许**用「各来源分别翻页/按天批量/offset」替代这个合并；不得沿用旧 `items.truncate(limit)` 后无 `has_more` 的做法。若 Doris 查询不能稳定表达该 keyset（`TaskId` 类型/排序不支持），后端必须先解决或明确拒绝 cursor 模式，不可静默降级为截断。

**时间范围 SQL**（table/chain 与 view 统一为半开区间，见 §2.6）：

- table：`substr(r.started_at,1,10) >= :from AND substr(r.started_at,1,10) < :to_exclusive`（`to_exclusive = to + 1 day`，在 Rust 计算 `NaiveDate + 1 day`）；等价于现有 `>= from AND <= to` 的整天闭区间。
- chain：同上，对 `c.ts`，并保留 `COALESCE(c.marked,1)=1`。
- view：`CreateTime >= :from || ' 00:00:00' AND CreateTime < :to_exclusive || ' 00:00:00'`；比旧 `<= 'to 23:59:59'` 更严谨地覆盖 `23:59:59.xxx`（Doris 当前秒精度下等价）。`lo` 不再接受 `since`；`from` 直接用。

**来源失败（重要）**：

- 新 cursor 模式需要 view（`kind=all` 或 `kind=view`）时，若没有 Doris 连接/配置、Doris 不可达或查询失败/超时 → **503 `source_unavailable`，不返回 items/next_cursor**。这样 `has_more`、cursor 与「全部」语义可信；不会出现「页里少了 view，却称已加载全部」。
- `kind=table` / `kind=chain` 不访问 Doris。
- 旧模式保持 `warn!` + 尽力返回的行为（兼容），文档/UI 继续标注旧路径的降级；两者明确区分。

**响应**：

```json
{
  "items": [ { "kind": "table", "id": 1885, "job_id": 279, "name": "...", "...": "同旧 HistoryItem 字段" } ],
  "next_cursor": "...",
  "has_more": true,
  "total": null,
  "from": "2026-12-10",
  "to": "2026-12-16",
  "kind": "all"
}
```

- `items` 的单条形状**保持 legacy 各 kind 的字段**（table/view/chain 的现有 JSON 投影，`runs.rs:424-436,486-501,532-549`），不清空 `job_name/window/ms` 等已有字段；不加未知必填字段。
- `total`：v1 建议始终 `null`（跨 SQLite/Doris 的精确 COUNT 昂贵或不可得）；若单源/实现能给出精确值可返回 number（同一筛选范围，不得近似、不得把已加载数当总数）。UI 必须兼容 `null`。
- `from`/`to`/`kind` 必须回显生效值（客户端的下一页必须复用同一组；`from/to` 缺失在新模式本来就 400）。
- `items` 为空且来源健康：`has_more=false`、`next_cursor=null`、`total:null`；不应把来源失败表现为此形状（失败是 503）。

**SQL 草稿（结构示意）**：

```sql
-- table，第一页（T/cursor 条件仅续页追加）
SELECT r.id, r.job_id, COALESCE(j.name,'') AS job_name, r.status,
       r.total_tables, r.ok_tables, r.failed_tables, r.started_at,
       r.finished_at, r.message
FROM run r LEFT JOIN job j ON j.id = r.job_id
WHERE substr(r.started_at,1,10) >= :from
  AND substr(r.started_at,1,10) < :to_exclusive
  /* status=ok: AND r.status IN ('SUCCESS','SUCCEEDED')；其余映射固定片段 */
  /* keyword 固定片段：job.name / r.message / CAST(r.id AS TEXT) */
  /* keyset：见 §2.4 的 (T, rank, id, name) 规则 */
ORDER BY replace(substr(r.started_at,1,19),'T',' ') DESC, r.id DESC
LIMIT :limit_plus_1;

-- chain（仅 kind=all|chain）
SELECT c.id, COALESCE(k.name,'') AS chain_name, c.run_id, c.status, c.doc_cnt,
       c.since_ts, c.until_ts, c.ts, c.message, COALESCE(j.name,'') AS job_name
FROM chain_run c
LEFT JOIN chain k ON k.id = c.chain_id
LEFT JOIN job j ON j.id = c.run_id
WHERE substr(c.ts,1,10) >= :from
  AND substr(c.ts,1,10) < :to_exclusive
  AND COALESCE(c.marked,1) = 1
  /* status/keyword/keyset 同规则 */
ORDER BY replace(substr(c.ts,1,19),'T',' ') DESC, c.id DESC
LIMIT :limit_plus_1;

-- view（仅 kind=all|view；Doris，字面日期仅经严格校验后插值/绑定）
SELECT MvName, Status, DurationMs, CreateTime, FinishTime, ErrorMsg, TaskId
FROM tasks('type'='mv')
WHERE CreateTime >= '<from> 00:00:00'
  AND CreateTime <  '<to_exclusive> 00:00:00'
  /* status 映射 + keyword(MvName/ErrorMsg/TaskId) + keyset 固定片段 */
ORDER BY CreateTime DESC, TaskId DESC, MvName ASC
LIMIT :limit_plus_1;
```

> 真实 Doris 的 `tasks()` 是否支持上述 placeholders/`CAST(TaskId AS BIGINT)`/keyset 条件、`TaskId` 是否总能数值化，必须用真实 Doris 验证；本仓库当前 QA 的 Doris 不可达，未验证（开放项）。

**Cursor token（runs-all）**：`key` 建议 `[startedAtKey, kindRank, id, name]`（后端可按需加原始 TaskId 字段；客户端不解释，长度上限 8 个标量）。`fp` 包含生效 `from/to/kind/status/keyword` 和固定排序。

### 2.5 `GET /api/runs`（可选但纳入同一契约）

**请求参数**

| 参数 | 值 / 默认 | 语义 |
|---|---|---|
| `pagination` | 必填 `cursor` | 新 envelope；缺省走 legacy 数组 |
| `limit` | 1..200，默认 50 | 新路径上限 200（legacy 仍正数 ≤500） |
| `cursor` | 可选 opaque | 绑定 keyword/status/sort/order |
| `keyword` | 可选，trim 后 1..200 | 匹配 `COALESCE(job.name,'')`、`run.message`、`run.id` 十进制字符串（与现有运行表的可搜索字段一致；不含 trigger/status） |
| `status` | `all`/`ok`/`fail`/`running`/`stopped` | 与 §2.4 同一映射（`run.status IN (...)`） |
| `sort` | `started_at`（默认）/ `id` | 白名单 |
| `order` | `asc`/`desc`（默认 `desc`） | 主排序与 `id` tie 同向 |

**响应**：`{items: RunOut[], next_cursor, has_more, total}`；`RunOut` 字段保持 `runs.rs:9-22`；`total` 建议精确 `COUNT(*)`（SQLite 单表 + LEFT JOIN job，成本可控；也可为 null）。
**排序**：默认 `ORDER BY r.started_at DESC, r.id DESC`（新路径，与 legacy `id DESC` 不同；切 UI 时需知悉）；`sort=id` 时 `ORDER BY r.id <order>`。同 started_at 由 `r.id` 唯一破平。
**SQL 草稿**：

```sql
SELECT r.*, COALESCE(j.name,'') AS job_name
FROM run r LEFT JOIN job j ON j.id = r.job_id
WHERE 1=1
  /* status 固定片段：r.status IN (...) */
  /* keyword 固定片段：instr(lower(COALESCE(j.name,'')), lower(:kw)) > 0
     OR instr(lower(COALESCE(r.message,'')), lower(:kw)) > 0
     OR instr(CAST(r.id AS TEXT), :kw) > 0 */
  /* keyset（desc；asc 反向）：
     started_at < :last_started_at
     OR (started_at = :last_started_at AND r.id < :last_id) */
ORDER BY r.started_at DESC, r.id DESC
LIMIT :limit_plus_1;
```
`total` 使用同一 FROM/WHERE 去掉 keyset/order/limit 的 `COUNT(*)`。取 `limit+1` 判 `has_more`；空结果 envelope 同上。legacy `/api/runs?limit` 的负值漏洞在 TODO P0-5 修复，不影响新路径。

### 2.6 时间、时区与日期边界（必须按此实现/测试）

1. **当前存储不是 UTC**：`db::now()`（`db.rs:843-846`）为 `chrono::Local::now().to_rfc3339_opts(SecondsFormat::Secs, false)`，带服务器本地偏移（当前环境 `+08:00`）、秒精度。`job.created_at/updated_at`、`run.started_at/finished_at`、`chain_run.ts` 都由它或等价的本地时间文本写入；`run` 的示例本地库值为 `2026-11-27T08:34:07+08:00`。
2. **v1 日期参数语义：服务器本地自然日、闭区间整天**：
   - `from` / `to` 是用户选择的本地日历日 `YYYY-MM-DD`；包含 `from 00:00:00` 至 `to 23:59:59.999…` 的全部服务器本地时间。
   - table/chain 存的是带本地偏移的 RFC3339：按其**本地日期前 10 位**匹配；实现建议 `substr(ts,1,10) >= :from AND substr(ts,1,10) < :to_exclusive`（`to_exclusive = to 的下一天`，由后端用真实日历运算，不能字符串 +1）。
   - view 的 Doris `CreateTime` 是无时区本地时间文本：`>= 'from 00:00:00' AND < 'to_exclusive 00:00:00'`（半开区间比旧 `<= to 23:59:59` 更严谨，秒精度数据下语义相同）。
   - **前端不得用 `Date.toISOString()` 把本地日期转 UTC**（`+08:00` 的 `2026-12-16 00:00` 会变 `2026-12-15T16:00Z` 导致跨日漏数）；使用本地日期格式化（现有 `isoDay` 同类逻辑，`web/src/lib/runs.ts:85-91`）。`buildRunsAllQuery` 原样保留日期字符串。
3. **cursor 模式的 from/to 必须显式**：`runs/all` 新路径缺少 `from/to` → 400；响应回显生效 `from/to`，下一页原样复用。这样不会因「今天」跨午夜变化而让同一 cursor 的边界漂移。legacy 仍保持动态最近 7 天旧行为。
4. **时间比较用本地墙钟文本**：全局 `started_at_key` 为本地墙钟秒（`replace(substr(ts,1,19),'T',' ')`）；不换算成 UTC。因此若部署时区改变，历史文本的墙钟语义与 cursor 都可能失效：**部署应固定服务器时区**；实现可在 cursor token 里加 `tz` 偏移声明并在不匹配时 400（可选增强，不改变 `fp` 字段序列）。未来若要统一 UTC 存储，必须另立 v2 并显式 tz 参数，不在本轮静默迁移。
5. 日期校验（新路径）在 Rust 用 `NaiveDate::parse_from_str("%Y-%m-%d")` 验证真实日历日，并校验 `from <= to`；不要复刻 `date_ok` 的形状检查。计算 `to_exclusive` 用 `chrono::NaiveDate::succ_opt()`；范围极端值（`9999-12-31`）下一天不存在 → 400 `invalid_date_range`。

### 2.7 游标格式、指纹与条件绑定

**格式（v1，客户端模块已实现）**：

```text
cursor = base64url_nopadding( UTF-8( JSON({
  "v": 1,
  "endpoint": "jobs" | "runs-all" | "runs",
  "sort": "<白名单值>",
  "order": "asc" | "desc",
  "fp": "<16 位小写 hex>",
  "key": [ ...keyset 标量... ]
}) ) )
```

- `base64url` 字符集 `A-Z a-z 0-9 - _`，无 `=` padding；最大值/长度上限建议 4096（客户端 `CURSOR_MAX_LENGTH`）。
- `endpoint/sort/order/fp/key` 均服务端校验；`v` 仅接受 `1`；未知版本/缺字段/非法 key → 400 `invalid_cursor`（前端 `decodeCursor` 返回 `null` 并丢弃）。
- **不透明 ≠ 加密**：base64url 可被解码；`key` 可能含任务名/时间等，不要把敏感信息放进去；如担心篡改可在 v1 上**加法**加 `sig`（如 HMAC-SHA256，服务端密钥）并校验；客户端 `decodeCursor` 会忽略额外字段。不要求本轮实现 HMAC。
- **指纹 `fp`**：对规范化筛选/排序字段做 FNV-1a 64-bit（UTF-8），16 位小写 hex。字段按固定顺序，每个值编码成 `UTF-8 字节长度 + ":" + 值` 后拼接，再计算。**`limit`、`cursor`、`pagination` 不参与**（换每页条数仍可沿用游标）；其余任何影响结果集/顺序的字段（含默认值物化后）都参与。

| endpoint | 指纹字段序列（按此顺序） |
|---|---|
| `jobs` | `["jobs", keyword, status, source_id("all"或十进制), mode, sort, order]` |
| `runs-all` | `["runs-all", from, to, kind, status, keyword, sort, order]`（新路径 sort 恒 `started_at`、order `desc`） |
| `runs` | `["runs", keyword, status, sort, order]` |

示例（与 `listPagination.ts` 的 `canonicalFilterString`/`listQueryFingerprint` 对齐）：

```text
jobs 默认：["jobs","","all","all","all","updated_at","desc"]
字节长度前缀："4:jobs0:3:all3:all3:all10:updated_at4:desc"
→ fp = 0785f5872718beda

jobs {keyword:"订单", status:"failed", source:7, mode:"slice", sort:"tables", order:"desc"}
→ canonical = "4:jobs6:订单6:failed1:75:slice6:tables4:desc" → fp = 36eec364d099dc66

runs-all {from:"2026-01-01", to:"2026-01-31", kind:"all", status:"fail", keyword:"失败 订单"}
→ canonical = "8:runs-all10:2026-01-0110:2026-01-313:all4:fail13:失败 订单10:started_at4:desc"
→ fp = 43da23ca587ed42f

runs {keyword:"x"} canonical = "4:runs1:x3:all10:started_at4:desc" → fp = 00f6ce16c84b1a43
```

以上金向量同时断言在 `web/src/lib/__tests__/listPagination.test.ts`；Rust 实现必须用同一向量测试，避免两端指纹算法/字节长度/默认值物化漂移。

服务端必须用与客户端相同的字段顺序/默认值物化规则、UTF-8 编码和 FNV-1a 64 算法；若服务端选择 SHA-256（更长）则必须同步更新 v1 模块与版本，不能混用。`fp` 不是安全边界（64-bit 可能碰撞），职责是**检测筛选/排序变化**；真正安全由认证、白名单 SQL 与服务端参数校验负责。

**条件变化处理**：

- 前端：`normalizeListQuery` / `build*Query` 发现 cursor 无效或 `fp/endpoint/sort/order` 不匹配时，自动丢弃 cursor（记录 issue `cursor_filter_mismatch`/`invalid_cursor`），相当于回到第一页。
- 后端：独立校验；有效 v1 token 但不匹配当前查询 → `400 cursor_filter_mismatch`（或统一 `invalid_cursor`），**绝不沿用旧 cursor 子句**。
- 校验顺序建议：先解析并校验所有白名单过滤/sort/order/date/limit（400 优先）→ 再校验 cursor 结构 → 计算规范化指纹比对 → 执行查询。即使 cursor 和 filters 同时非法，也必须 400；不要因 cursor 匹配就跳过新 filter 校验。
- 不匹配的 cursor 即使不报错，也绝不能只重新解释 key 而沿用；文档要求 400 是契约，便于测试定位。

### 2.8 权限、隔离与一致性

- **角色入口**：保持 §1.4 的 guard/策略表；新增查询参数不新增权限旁路。`GET /api/jobs`、`/api/runs/all`、`/api/runs` 均为 `Access::Editor`。`AUTH=off` 时按本地可信模式放行。
- **SQL 层**：
  - 当前没有用户归属模型，v1 查询的「权限范围」即全局（与现在一致）；所有 list/count/keyset 查询都必须在**同一个 handler/同一份基础 WHERE** 内构造，不能先查再在 Rust/JS 里过滤（否则分页条数、total、has_more 全错）。
  - 未来加入按用户隔离时，必须把归属谓词放进基础 WHERE（例如 `job.owner_user_id = :session_user OR :is_admin`，`run` 通过 `job_id` 关联；`chain_run` 通过 `chain.target_job_id`/归属表；Doris view 需单独方案），并同时作用于 page、count、keyset；cursor 的 `fp` 也必须绑定有效可见范围或由服务端重新执行谓词。**不允许**通过 query 的 `user_id/owner` 扩大范围。
  - `run.owner` 是执行器实例，不是用户；不要拿来当 `user_id` 或权限列。
- **隔离验收**（后端 TODO 独立项）：两用户 A/B + admin + viewer；A 不可通过任何筛选/cursor/total 推断 B 的记录（即使猜 id）；`total` 与 items 同范围；AUTH=off 行为单测。**当前无用户隔离可测，属于尚未实现的开放项**。
- **一致性/ETag**：v1 **不提供** ETag、`If-None-Match`、快照版本或事务读视图。keyset 翻页是「实时数据的尽力而为」：翻页期间有新记录插入/状态变化时，新记录可能不在当前翻阅序列、状态变化可能让行移入/移出 `status` 筛选；客户端按唯一键去重、刷新时回到第一页。若需要严格快照分页，另立带 snapshot token 的契约。`total` 是某一时刻的 COUNT，可能与本页/后续页略有漂移，UI 显示「约/共」需谨慎（未获精确保证时用 total=null 或标注）。
- **缓存**：列表响应默认 `Cache-Control: no-store`（或至少不共享缓存；认证数据不可被代理缓存）；v1 不引入 ETag。

---

## 3. 前端体验与接入规则（后续切换；本轮不改 UI）

1. **切换开关**：新调用点只走 `pagination=cursor`；旧 UI 保持原调用不动（legacy），可按路由/feature flag 灰度；回滚即恢复旧调用点，后端旧路径始终保留。
2. **条件变化**：任何 keyword/status/source/mode/from/to/kind/sort/order 变化都重置 cursor 并回到第一页；用 `build*Query` 自动丢弃旧 cursor；不要保留旧页 items 冒充新查询结果（可保留旧列表直到新响应成功，但需明确 loading/禁用旧操作）。
3. **竞态**：快速连续搜索/切筛选时 `AbortController.abort()` 取消在途请求，并用 `PageRequestGuard`（`next()/isCurrent()/invalidate()`）丢弃晚到的旧响应；组件卸载 `invalidate()`。旧响应即使先到/晚到都不能覆盖新查询。
4. **total**：`total` 可能 `null`（尤其 runs/all）；UI 显示「已加载 N 条 · 总数未知」或仅加载更多，不要显示「共 N 条/第 x/共 y 页」；若数字存在，只在服务端给出时显示。禁止用 `items.length` 推断总数。
5. **加载更多**：以 `has_more === true && next_cursor` 显示按钮/继续；`has_more=false` 显示「已到末页」；旧响应包装的 `legacy:true` 不能显示「已到末页」（只能说明旧接口没有游标、可能截断），应继续沿用旧 UI 的按天/capped 说明直到切到新模式。
6. **去重与排序**：新页用 `mergePage` 按 `kind:id`（Jobs 用 id）去重并保持服务端顺序；不要在前端重新排序全量/按本地规则重排（会破坏服务端游标）。同日分组仅作展示（`groupHistory`）；服务端按 started_at 倒序足够呈现日期组。
7. **保留状态**：Jobs 继续把 `keyword/status/source/mode/sort/order` 写入 URL query（可沿用现有 q/status/source/mode/sort 键，映射到新 API 参数）；Runs 保留 kind/from/to/status/keyword；可把 cursor 放入 URL 以便返回恢复（cursor 不含敏感信息；不要放 token/密码）。从详情返回优先恢复上次查询与滚动位置，而不是一律回第一页；URL 手改/返回的 cursor 若失效按 400 自动回第一页并提示。防抖保持（240ms）只对新查询做，不逐字符请求。
8. **不一次性下载全部**：Jobs 首屏只取一页；不要再 `api.jobs.list()` 全量或把 `limit=1000` 当分页。Runs 历史切到 `kind=all` 单请求后，不再并行三次全量；`/api/runs` 表格也只加载当前页/最近页。旧视图今日统计如需全量可用专用汇总接口，不能用列表循环。
9. **状态完整性**：加载中、空结果（真无记录 vs 筛选无命中）、请求失败保留错误与重试、加载更多失败保留当前 cursor 可重试、无更多、总数未知、视图源不可用（503）分别文案；不要用旧数据冒充新筛选结果。
10. **Jobs 分组/排序前置条件**（未解决前不要切换 Jobs UI）：
    - 总任务与子任务归组、搜索命中总任务名保留全部子任务、隐藏空组等现行行为依赖全量；需产品选择「扁平列表」「新增 `/api/jobs/entries`（把 group 当 entry 分页）」或「服务端按组返回父子」之一。推荐优先评估 `/api/jobs/entries` 或在 Jobs 端保留全量；**不建议**直接改当前 `Jobs.vue` 使用扁平新接口而悄悄丢失归组。
    - 现有 `sort=name` 是 zh-Hans-CN 拼音序，新 API `name` 是 SQLite NOCASE 二进制序；`sort=tables` tie-break 与现有「count desc 后 name asc」也不同。切换前需产品确认可接受，或后端提供稳定的拼音排序键/客户端只保留不依赖本地排序的选项。
    - 现有默认每页 8/12/24，API 默认 50/最大 200；UI 可继续请求 8/12/24 或改 50 一档，但不要超过 200。

---

## 4. 前端兼容准备（本轮实际交付）

### 4.1 `web/src/lib/listPagination.ts`

纯 TypeScript、无 Vue/网络/副作用，可被未来 Jobs/Runs 调用。核心导出（详见源码 JSDoc）：

| 类别 | API |
|---|---|
| 常量 / 白名单 | `LIST_LIMIT_DEFAULT=50`、`LIST_LIMIT_MAX=200`、`LIST_KEYWORD_MAX=200`、`CURSOR_VERSION=1`、`CURSOR_PAGINATION_MODE='cursor'`、`JOB_STATUS_WHITELIST`、`RUN_STATUS_WHITELIST`、`JOB_MODE_WHITELIST`、`JOB_SORT_WHITELIST`、`RUNS_ALL_SORT_WHITELIST`、`RUNS_SORT_WHITELIST`、`RUN_KIND_WHITELIST`、`SORT_ORDERS`、`CURSOR_ENDPOINTS` |
| 类型 | `PageRequest`、`NormalizedListQuery`、`ListQueryIssue`、`PageResponse<T>`、`CursorToken`、`CursorKey`、`LegacyShape`、各筛选/排序 union、`MergePageOptions<T>` |
| 规范化 | `normalizeListQuery(input)` → 白名单/夹取/默认 + `issues`；`isCalendarDay(value)`；`buildJobsQuery(filters)`、`buildRunsAllQuery(filters)`、`buildRunsQuery(filters)` → `URLSearchParams`（稳定键序、含 `pagination=cursor`；`runs-all` 缺/非法日期抛 `ListQueryError`；条件变化自动丢弃旧 cursor） |
| 游标 | `encodeCursor(token)`（非法抛 `ListQueryError`）、`decodeCursor(raw)`（非法返回 `null`）、`cursorMatchesFilters(token, filters)`；`canonicalFilterString(query)`、`listQueryFingerprint(query)` |
| 响应/合并 | `parseEnvelopeOrLegacy<T>(json, legacyShape='array' | 'runs-all-object')`、`mergePage(existing, page, {keyOf?})`、`defaultPageItemKey(item)`、`nextPageRequest(filters, page)`（仅 `has_more` 且 `next_cursor` 非空时返回；否则 `null`） |
| 竞态 | `PageRequestGuard`（`next/isCurrent/invalidate`）、`createRequestSequence()`；仅序号，不取消网络，配套 `AbortController` |
| 错误 | `ListQueryError`（带 `issues`） |

设计要点（与 §2 一一对应）：

- `pagination=cursor` 由 build 函数始终发出；旧调用不经过这些函数（或可用 `api.*` 旧方法）保持 legacy。
- `normalizeListQuery` 对非法值不抛库错误：记录 `ListQueryIssue`（`field/code/message/fatal`）并回退安全默认；`limit>200` 夹取到 200；`runs-all` 日期问题是 `fatal`，builder 抛 `ListQueryError`。后端仍须独立 strict 校验（不能依赖客户端规范化）。
- `buildJobsQuery` 键序：`pagination, limit, cursor?, keyword?, status?, source_id?, mode?, sort, order`；`source` 输入 → `source_id` 输出；`all` 省略；`sort/order` 始终显式发出。
- `buildRunsAllQuery` 键序：`pagination, limit, cursor?, from, to, kind, status?, keyword?`；`from/to` 原样保留；不发出 `since/latest/sort/order`（固定排序不需要；传非法 sort/order 会回退并记 issue）。
- `buildRunsQuery` 键序：`pagination, limit, cursor?, keyword?, status?, sort, order`。
- `parseEnvelopeOrLegacy`：
  - 旧数组 → `{items:[...], next_cursor:null, has_more:false, total:null, legacy:true}`；
  - `legacyShape='runs-all-object'` 且旧对象 `{from,to,kind,items}` → 同上并保留 `from/to/kind`、`legacy:true`；旧对象包装后的 `has_more=false` 不代表已取尽，必须看 `legacy`；
  - 新 envelope：校验 `items` 数组、`has_more` 布尔、`next_cursor` 形状与互斥、`total` null/非负安全整数（缺省容忍为 null）、`has_more/cursor` 一致性；非法抛 `ListQueryError`（HTML 等错误页也被拒）。
- `mergePage`：先 existing 后 incoming，按唯一键先去重（先到者保留），不改输入；默认键普通 `String(id)`、有 `kind` 用 `${kind}:${id}`、`view id=0` 用 `view:0:started_at:name`；支持 `keyOf`。**前端按原顺序追加，不要重排**。
- `nextPageRequest(filters, page)` 不改变入参；`total:null` 不影响翻页。

### 4.2 后续接入 Jobs / Runs 的最小切换方式（本轮没改）

**Runs 历史**（建议先切，风险较小）：

1. 在 `Runs.vue`/`lib/runs.ts` 增加新路径函数，保留 `pullHistoryPage` 作 fallback/feature flag；新路径首屏 `buildRunsAllQuery({from,to,kind:'all',status,keyword,limit:50})`，用 `fetch(url,{signal})` 调新 URL（需 API 封装更新，或直接用现有 `req`），`parseEnvelopeOrLegacy(json,'runs-all-object')`；若 envelope 是 `legacy` 则继续旧逻辑。
2. 新响应非 legacy：`mergePage` 追加；`nextPageRequest` 生成下一页；`has_more` 控制按钮；`total` 为 null 显示「已加载 N 条」；失败保留 cursor 可重试；`kind/from/to/status/keyword` 变化时 `guard.invalidate()` + `AbortController.abort()` + 清 cursor/items（或暂时保留旧列表直到成功但禁用操作）。
3. 仍可按 `groupHistory` 做日期分组展示；`historyKey` 与模块默认键口径一致，但建议显式传 `keyOf: historyKey` 防止未来字段变化。
4. 回滚：恢复 `pullHistoryPage` 旧调用即可（后端 legacy 一直在）；新模块是新增文件，不被旧 UI 引用。

**Jobs**：

1. 先解决 §3.10 的分组/排序语义；未决定前不要切换 `Jobs.vue`/`useJobsListModel.ts`。
2. 如果确认扁平列表：把加载改为 `buildJobsQuery({keyword:filters.q,status,source:filters.source, mode:filters.mode, sort: mapSort(filters.sort), order, limit: pageSize, cursor})`；`parseEnvelopeOrLegacy<Job>(json,'array')`；`mergePage` 去重；页码/加载更多由服务端 `has_more` 驱动。映射：`default→sort=updated_at,order=desc`（注意默认顺序从 id desc 变 updated_at desc）、`name→sort=name,order=asc`（注意拼音→NOCASE）、`tables→sort=tables,order=desc`；旧 `size` 是 8/12/24，可直接作为 limit（服务端允许 1..200）。`total` 若为 null，分页器不能显示总页数，应改「加载更多」或仅在 total 存在时算页。
3. 若保留分组：评估后端 `/api/jobs/entries`（把总任务组/独立任务作为 entry 分页，子任务随组返回）或在未迁移前保留全量 Jobs 列表；不要用扁平 `/api/jobs` 直接替换。
4. 回滚：恢复 `api.jobs.list()` + `buildJobsView`；后端 legacy 返回旧数组。

### 4.3 本轮验证范围（实际执行）

- 纯模块 + 单测：`cd web && npx vitest run src/lib/__tests__/listPagination.test.ts` → **29 tests passed / 29**（详见交付消息）。
- `cd web && npx eslint src/lib/listPagination.ts src/lib/__tests__/listPagination.test.ts` → exit 0（新文件 0 error/0 warning）。
- 限定范围类型检查：`cd web && npx tsc --noEmit --strict --noImplicitOverride --noFallthroughCasesInSwitch --target ES2022 --module ESNext --moduleResolution Bundler --lib ES2022,DOM,DOM.Iterable --skipLibCheck --types vite/client src/lib/listPagination.ts src/lib/__tests__/listPagination.test.ts` → **exit 0**。
- 全量 `npx vue-tsc --noEmit`：输出中**没有 `listPagination` 相关错误**；全局检查仍被并行工作区的其他测试文件阻断（本报告定稿时运行：`src/lib/__tests__/perf-runtime.test.ts(383,12)/(384,12): error TS18047: 'snap.frameGaps.byKind' is possibly 'null'`；不属于本任务，随并行改动变化）。本任务未改任何现有源码或配置。
- **未执行**：真实后端分页集成、Rust 测试、数千数据集页面性能、真实 HANA/Doris、Playwright 分页行为（后端未实现，不能测；不把纯函数/单测说成集成通过）。

---

## 5. 为什么本轮没有实现后端 / 当前仍是开放问题

1. **独占写入范围**：本任务只允许新增/修改契约、TODO、`listPagination.ts` 与其单测；禁止改现有后端/脚本/现有前端源码、`package.json`/lock。后端分页需要改 `jobs.rs`/`runs.rs`（以及可能的 `db.rs`、`auth`/用户模型）、加索引迁移与回归测试，超出范围。
2. **不是加一个 `LIMIT` 就完成**：Jobs 要解决 `updated_at` 暴露、`failed/running` 的权威最近运行查询、`source/mode/keyword` SQL 下推、`GROUP` 归组兼容、N+1 装载；Runs/all 要解决三来源（SQLite+Doris）跨源 keyset、`kind=all` 含 chain、view 状态/关键字下推、稳定 tie-break、Doris 不可用 fail-closed；Runs 要修 legacy 负 limit 并统一排序。
3. **数据库/性能未验证**：需要新增索引（`job(updated_at,id)`、`run(job_id,id)`、`run(started_at,id)`、`chain_run(ts,id)` 等）、迁移（当前 `SCHEMA_VERSION=2` → v3）及真实规模基准；本轮没有修改数据库，也没有数千/上万条真实压测。
4. **Doris 能力/可用性**：`tasks('type'='mv')` 的 keyset/status/keyword 下推、`TaskId` 类型与排序、跨源合并复杂度需要在真实 Doris 验证；当前环境 QA Doris 不可达，不能伪造验证。
5. **用户隔离缺数据模型**：当前无 `job` 所有者/租户列；要满足「按用户隔离」必须做 schema + 会话注入 + SQL 谓词 + 多用户测试，这是独立的安全改造，不能在分页 PR 中顺手假实现。
6. **产品决策未定**：Jobs 总任务分组是否保留、`name` 是否必须拼音排序、默认排序从 `id DESC` 迁到 `updated_at DESC` 是否可接受、Runs 旧 path 是否保留、新 `kind=all` 是否正式改为三合一，都需确认（§6）。

**开放项清单**：后端三个端点 cursor 模式未实现；Jobs 分组策略未定；用户隔离未实现；Doris keyset 未验证；大数据集/真实环境未测；HMAC 游标可选未做；`total` for runs/all 策略默认 null 待实现确认。**结论：列表服务端分页仍未关闭，本轮只完成了事实核查、契约、兼容纯模块与单测。**

---

## 6. 风险与待确认

| 风险 / 待确认 | 影响 | 当前处理 |
|---|---|---|
| Jobs 总任务/子任务归组 vs 扁平分页 | 直接切换会丢组/漏父任务/搜索命中规则变 | **切换阻断项**；先选策略（推荐 `/api/jobs/entries` 或暂不切 Jobs） |
| `sort=name` 拼音序 → SQLite NOCASE 序 | 中文用户看到的排序变化 | 契约明确差异；上线前产品确认或后端生成拼音 key（额外复杂度） |
| 默认排序/页大小变化（id desc/8–24 → updated_at desc/50） | 首屏顺序、刷新体验变化 | 新路径默认按 guide 建议；UI 可显式传 sort/order/limit；发布说明注明 |
| `failed/running` 旧 UI 仅看最近 80 条 vs 新 API 权威最近一次 | 状态统计数字可能变化（新语义更准） | 契约写清；切换时同步更新卡片口径/文案 |
| `kind=all` legacy 不含 chain vs 新 all 含 chain | 旧调用方与新调用方结果不同 | 由 `pagination=cursor` 隔离；新前端按新语义；契约明确 |
| 新 `runs/all` view 不可用 → 503 vs 旧静默空 | 可用性体验变化（但不再误报空） | 新路径 fail-closed；旧卡片仍 legacy；UI 需错误态/重试 |
| Doris `TaskId` 非数值/重复/`tasks()` 不支持 keyset | 无法保证 view 稳定分页或实现复杂 | 用真实 Doris 验证；不满足则新 view 分页暂缓，不能悄悄退回截断 |
| 本地日期语义 + 部署时区改动/跨夏令时 | 跨日边界/排序变化 | v1 固定服务器时区；前端不 UTC 转换；未来显式 tz 另立版本 |
| `total` 可能为 null/漂移 | 分页器无法显示总页数 | 模块/契约强制 null-safe；UI 加载更多模式 |
| FNV 64-bit 游标指纹/无 HMAC | 非安全边界、可碰撞/解码 | 不用于授权；不存敏感；可加 sig；筛选变化由服务端校验 |
| 真实规模性能未知 | 关键字/表数排序/COUNT 可能慢 | TODO 列索引 + 数据集测试；建议 total 可空、关键字检索演进 FTS |
| Jobs 扁平 item 仍带全部 `tables` | 单页 50×大配置可能大 | 保持旧形状兼容；可后续评估 summary；不是本轮阻塞 |

---

## 7. 源码索引（核查快照）

| 主题 | 位置（核查时刻） |
|---|---|
| 路由 / Jobs list / load_job / JobOut | `crates/data2x-server/src/api/jobs.rs:109-128,158-200,1154-1166` |
| Jobs 写入 `updated_at` | `crates/data2x-server/src/api/jobs.rs:532-559,561-594,701-705,1062-1084` |
| DB schema job/run/chain_run、索引、迁移版本 | `crates/data2x-server/src/db.rs:31-46,66-78,106-108,132-147,577-579,747-769,843-846` |
| 本地时间 `now()` | `crates/data2x-server/src/db.rs:843-846` |
| Runs list/runs-all/detail/routes | `crates/data2x-server/src/api/runs.rs:9-119,220-267,391-579` |
| 鉴权 guard / 策略 / allows | `crates/data2x-server/src/api/auth.rs:173-222`、`api/policy.rs:42-53,150,232-238,289-296` |
| 运行租约 owner（执行器实例，不是用户） | `crates/data2x-server/src/engine/lease.rs:9-14,30-32`、`engine/runner.rs:507-519` |
| API 旧前端调用 | `web/src/api.ts:622-664,700-714` |
| Jobs 加载与客户端模型 | `web/src/views/Jobs.vue:60-120`、`web/src/views/useJobsListModel.ts:55-205`、`web/src/lib/jobsList.ts:13-17,38-53,101-130,133-148,197-256` |
| Runs 历史/表格/按天回退 | `web/src/views/Runs.vue:25-48,84-87,168-213,257-260,349`、`web/src/lib/runs.ts:24-36,211-237,242-267,297-382` |
| 上轮报告 §9 | `docs/audit/DATA2X_FRONTEND_FINAL_REMEDIATION_REPORT.md:251-258` |
